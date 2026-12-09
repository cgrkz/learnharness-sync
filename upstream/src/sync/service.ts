/**
 * Sync inside the LearnHarness server: sign-in, the passphrase, and the
 * engine's schedule. One instance per server process (globalThis, like the
 * event bus), started lazily by the first /api/sync or /api/events request.
 *
 * Schedule: every 30 s, shortly after local changes (turns, renames,
 * deletions, graph updates), and the moment the relay reports a change
 * from another device. Events this service emits itself never re-trigger it.
 *
 * Configuration (environment, baked in per build):
 *   LH_SYNC_RELAY_URL            your relay (https://learnharness-sync.<you>.workers.dev)
 *   LH_SYNC_GOOGLE_CLIENT_ID     the Desktop OAuth client
 *   LH_SYNC_GOOGLE_CLIENT_SECRET (Google issues one to Desktop clients)
 *   LH_SYNC_DEV_SECRET           local relay only: sign in without Google
 */
import os from "node:os";
import path from "node:path";
import { AUTH_FILE, PATHS } from "../../config.ts";
import { emit, subscribe, type ServerEvent } from "../core/events.ts";
import { isTurnRunning } from "../server/turn-liveness.ts";
import { createKeyring, keysFromDataKey, rewrapKeyring, unlockKeyring, type SyncKeys } from "./crypto.ts";
import { clearCredentials, credentialsFile, readCredentials, writeCredentials, type SyncCredentials } from "./credentials.ts";
import { SyncEngine, type SyncStatus, type TrashEntry } from "./engine.ts";
import { startGoogleSignIn, type PendingSignIn } from "./google-oauth.ts";
import { Attachments } from "./attachments.ts";
import { setRemoteFileResolver } from "../agent/tools/remote-files.ts";
import fs from "node:fs";
import { LocalData } from "./local.ts";
import { onStoreWrite } from "../store/atomic-write.ts";
import { RelayClient, registerDevice, type RelayDevice, SignedOutError } from "./relay-client.ts";

const INTERVAL_MS = 30_000;
const LOCAL_DEBOUNCE_MS = 2_000;
const TRIGGER_EVENTS = new Set<ServerEvent["type"]>(["turn-started", "turn-settled", "chats-changed", "record-changed", "side-chats-changed", "sources-changed", "jobs-changed", "activity-changed"]);

export interface SyncOverview {
	configured: { relay: boolean; google: boolean; dev: boolean };
	signedIn: boolean;
	unlocked: boolean;
	email: string | null;
	deviceName: string | null;
	status: SyncStatus | null;
	signingIn: boolean;
}

function defaultDeviceName(): string {
	if (process.env.LH_ANDROID === "1") return "Phone";
	if (process.platform === "darwin") return "MacBook";
	return os.hostname() || "Computer";
}

export interface SyncPreferences {
	/** Phone only: files over 10 MB wait for Wi-Fi (default: any connection). */
	wifiOnlyBigFiles: boolean;
}

/** The Android shell writes {"metered": bool} to LH_ANDROID_NETWORK_FILE
 *  when the connection changes; elsewhere the network is never metered. */
function networkMetered(): boolean {
	const file = process.env.LH_ANDROID_NETWORK_FILE;
	if (!file) return false;
	try {
		return (JSON.parse(fs.readFileSync(file, "utf-8")) as { metered?: boolean }).metered === true;
	} catch {
		return false;
	}
}

function platformName(): string {
	return process.env.LH_ANDROID === "1" ? "android" : process.platform;
}

class SyncService {
	private readonly file = credentialsFile(AUTH_FILE);
	private engine: SyncEngine | null = null;
	private keys: SyncKeys | null = null;
	private timer: ReturnType<typeof setInterval> | undefined;
	private debounce: ReturnType<typeof setTimeout> | undefined;
	/** A reply starting or finishing: sync promptly (the lease, the final
	 *  answer), never pushed back by the debounce of ordinary writes. */
	private soon: ReturnType<typeof setTimeout> | undefined;
	private listener: { close(): void } | null = null;
	private unsubscribe: (() => void) | null = null;
	private unwatchWrites: (() => void) | null = null;
	/** >0 while the engine writes remote changes (those aren't local edits). */
	private selfWrites = 0;
	private emitting = false;
	private pendingSignIn: PendingSignIn | null = null;
	private lastSeq = 0;
	private lastAnnounced = "";

	private relayUrl(): string | null {
		return readCredentials(this.file)?.relayUrl ?? process.env.LH_SYNC_RELAY_URL ?? null;
	}

	/** A reply to this chat is running on another device (its lease). */
	isBusyElsewhere(chatId: string): boolean {
		return Boolean(this.engine?.status.busyElsewhere[chatId]);
	}

	overview(): SyncOverview {
		const creds = readCredentials(this.file);
		return {
			configured: {
				relay: Boolean(this.relayUrl()),
				google: Boolean(process.env.LH_SYNC_GOOGLE_CLIENT_ID),
				dev: (process.env.LH_SYNC_DEV_SECRET ?? "").length >= 16,
			},
			signedIn: Boolean(creds),
			unlocked: Boolean(creds?.dataKey),
			email: creds?.email ?? null,
			deviceName: creds?.deviceName ?? null,
			status: this.engine?.status ?? null,
			signingIn: this.pendingSignIn !== null,
		};
	}

	private announce(): void {
		this.emitting = true;
		try {
			emit("sync-status", {});
		} finally {
			this.emitting = false;
		}
	}

	/** Start the engine if this device is signed in and unlocked. Idempotent. */
	ensureStarted(): void {
		if (this.engine) return;
		const creds = readCredentials(this.file);
		if (!creds?.dataKey) return;
		this.keys = keysFromDataKey(Buffer.from(creds.dataKey, "base64"));
		const relay = new RelayClient(creds.relayUrl, creds.token);
		const local = new LocalData(PATHS.data);
		for (const method of ["write", "remove"] as const) {
			const original = local[method].bind(local) as (...args: unknown[]) => unknown;
			(local as unknown as Record<string, (...args: unknown[]) => unknown>)[method] = (...args) => {
				this.selfWrites++;
				try {
					return original(...args);
				} finally {
					this.selfWrites--;
				}
			};
		}
		const attachments = new Attachments({
			local, relay, keys: this.keys, cacheDir: path.join(PATHS.data, "sync", "files"),
			holdBigDownloads: () => this.preferences().wifiOnlyBigFiles && networkMetered(),
		});
		setRemoteFileResolver((raw) => attachments.localPathFor(raw));
		this.engine = new SyncEngine({
			attachments,
			local,
			relay,
			keys: this.keys,
			deviceId: creds.deviceId,
			deviceName: creds.deviceName,
			stateFile: path.join(PATHS.data, "sync", "state.json"),
			isBusy: (chatId) => isTurnRunning(chatId),
			onApplied: (change) => {
				this.emitting = true;
				try {
					if (change.listChanged) emit("chats-changed", {});
					for (const chatId of change.chats) emit("record-changed", { chatId });
					if (change.graph || change.settings) emit("sync-applied", { graph: change.graph, settings: change.settings });
				} finally {
					this.emitting = false;
				}
			},
			onStatus: (status) => {
				if (status.phase === "signed-out") void this.stop();
				// Announce what a person would notice: the phase, an error, a
				// reply running elsewhere, or "synced N min ago" moving on.
				const signature = JSON.stringify([status.phase === "syncing" ? "idle" : status.phase, status.error, status.busyElsewhere, Math.floor((status.lastSyncAt ?? 0) / 60_000)]);
				if (signature === this.lastAnnounced) return;
				this.lastAnnounced = signature;
				this.announce();
			},
		});
		this.timer = setInterval(() => void this.engine?.sync(), INTERVAL_MS);
		this.timer.unref?.();
		this.unsubscribe = subscribe((event) => {
			if (this.emitting || !TRIGGER_EVENTS.has(event.type)) return;
			if (event.type === "turn-started" || event.type === "turn-settled") {
				clearTimeout(this.soon);
				this.soon = setTimeout(() => void this.engine?.sync(), 300);
				return;
			}
			clearTimeout(this.debounce);
			this.debounce = setTimeout(() => void this.engine?.sync(), LOCAL_DEBOUNCE_MS);
		});
		// Settings, themes, prompts and the graph have no server event: a
		// store write there (not sync's own) schedules a sync. Lessons and
		// jobs already announce themselves through events.
		const watched = ["settings.json", "graph" + path.sep, "themes" + path.sep, "prompts" + path.sep].map((p) => path.join(/* turbopackIgnore: true */ PATHS.data, p) + (p.endsWith(path.sep) ? path.sep : ""));
		this.unwatchWrites = onStoreWrite((file) => {
			if (this.selfWrites > 0 || !watched.some((p) => (p.endsWith(path.sep) ? file.startsWith(p) : file === p))) return;
			clearTimeout(this.debounce);
			this.debounce = setTimeout(() => void this.engine?.sync(), LOCAL_DEBOUNCE_MS);
		});
		this.listener = relay.listen((seq, by) => {
			// The relay names the device behind each ping: our own writes are
			// skipped, and the other device's lease changes (a reply starting
			// or finishing there) pull at once even though they don't move seq.
			// An older relay doesn't say, so fall back to new-seq-only.
			if (by ? by === creds.deviceId : seq <= this.lastSeq) return;
			this.lastSeq = Math.max(this.lastSeq, seq);
			void this.engine?.sync();
		});
		void this.engine.sync();
	}

	private async stop(): Promise<void> {
		setRemoteFileResolver(null);
		clearInterval(this.timer);
		clearTimeout(this.debounce);
		clearTimeout(this.soon);
		this.listener?.close();
		this.unsubscribe?.();
		this.unwatchWrites?.();
		this.listener = null;
		this.unsubscribe = null;
		this.unwatchWrites = null;
		this.engine = null;
		this.keys = null;
	}

	// ── Sign-in ─────────────────────────────────────────────────────────────

	private async registered(auth: { idToken: string } | { devSecret: string }, relayUrl: string): Promise<void> {
		const name = defaultDeviceName();
		const reg = await registerDevice(relayUrl, auth, { name, platform: platformName() });
		const creds: SyncCredentials = { relayUrl, deviceId: reg.device.id, token: reg.token, email: reg.email, deviceName: name };
		writeCredentials(this.file, creds);
		this.announce();
	}

	/** Opens Google's sign-in; returns the page for the app to open in the browser. */
	async startGoogle(): Promise<{ authUrl: string }> {
		const relayUrl = this.relayUrl();
		const clientId = process.env.LH_SYNC_GOOGLE_CLIENT_ID;
		if (!relayUrl || !clientId) throw new Error("Sync isn't set up in this build (relay or Google client missing).");
		this.pendingSignIn?.cancel();
		const pending = await startGoogleSignIn({ clientId, clientSecret: process.env.LH_SYNC_GOOGLE_CLIENT_SECRET }, (idToken) => this.registered({ idToken }, relayUrl));
		this.pendingSignIn = pending;
		void pending.done.then(() => {
			if (this.pendingSignIn === pending) this.pendingSignIn = null;
			this.announce();
		});
		this.announce();
		return { authUrl: pending.authUrl };
	}

	/** Local relay development only (LH_SYNC_DEV_SECRET). */
	async signInDev(): Promise<void> {
		const relayUrl = this.relayUrl();
		const secret = process.env.LH_SYNC_DEV_SECRET ?? "";
		if (!relayUrl || secret.length < 16) throw new Error("Development sign-in is off.");
		await this.registered({ devSecret: secret }, relayUrl);
	}

	private client(): { creds: SyncCredentials; relay: RelayClient } {
		const creds = readCredentials(this.file);
		if (!creds) throw new Error("Sign in to sync first.");
		return { creds, relay: new RelayClient(creds.relayUrl, creds.token) };
	}

	/** Whether a passphrase was already set (on any device). */
	async keyringExists(): Promise<boolean> {
		return (await this.client().relay.keyring()) !== null;
	}

	/** First device: sets the passphrase. Other devices: unlocks with it. */
	async enterPassphrase(passphrase: string): Promise<{ created: boolean }> {
		const { creds, relay } = this.client();
		const existing = await relay.keyring();
		let keys: SyncKeys;
		let created = false;
		if (existing) {
			keys = await unlockKeyring(existing.data, passphrase);
		} else {
			const made = await createKeyring(passphrase);
			if (!(await relay.putKeyring(made.keyring, 0))) {
				// Another device set it a moment ago: unlock theirs instead.
				const theirs = await relay.keyring();
				if (!theirs) throw new Error("Couldn't save the passphrase. Try again.");
				keys = await unlockKeyring(theirs.data, passphrase);
			} else {
				keys = made.keys;
				created = true;
			}
		}
		writeCredentials(this.file, { ...creds, dataKey: keys.dataKey.toString("base64") });
		this.ensureStarted();
		this.announce();
		return { created };
	}

	async changePassphrase(current: string, next: string): Promise<void> {
		const { relay } = this.client();
		const ring = await relay.keyring();
		if (!ring) throw new Error("Sync has no passphrase yet.");
		const keys = await unlockKeyring(ring.data, current);
		if (!(await relay.putKeyring(await rewrapKeyring(keys, next), ring.version))) {
			throw new Error("The passphrase was changed on another device just now. Try again.");
		}
	}

	async devices(): Promise<{ devices: RelayDevice[]; current: string }> {
		return this.client().relay.devices();
	}

	async removeDevice(id: string): Promise<void> {
		const { creds, relay } = this.client();
		await relay.removeDevice(id);
		if (id === creds.deviceId) await this.signOut(false);
	}

	/** Stop syncing here. Lessons stay on this device. */
	async signOut(revoke = true): Promise<void> {
		const creds = readCredentials(this.file);
		await this.stop();
		if (creds && revoke) {
			try {
				await new RelayClient(creds.relayUrl, creds.token).removeDevice(creds.deviceId);
			} catch (err) {
				if (!(err instanceof SignedOutError)) console.error("[sync] sign-out: couldn't reach the relay:", (err as Error).message);
			}
		}
		clearCredentials(this.file);
		this.announce();
	}

	// ── Per-device preferences (never synced) ─────────────────────────────────

	private preferencesFile(): string {
		return path.join(PATHS.data, "sync", "preferences.json");
	}

	preferences(): SyncPreferences {
		try {
			const raw = JSON.parse(fs.readFileSync(this.preferencesFile(), "utf-8")) as Partial<SyncPreferences>;
			return { wifiOnlyBigFiles: raw.wifiOnlyBigFiles === true };
		} catch {
			return { wifiOnlyBigFiles: false };
		}
	}

	setPreferences(next: Partial<SyncPreferences>): SyncPreferences {
		const merged = { ...this.preferences(), ...(typeof next.wifiOnlyBigFiles === "boolean" ? { wifiOnlyBigFiles: next.wifiOnlyBigFiles } : {}) };
		fs.mkdirSync(path.dirname(this.preferencesFile()), { recursive: true });
		fs.writeFileSync(this.preferencesFile(), JSON.stringify(merged));
		return merged;
	}

	trash(): TrashEntry[] {
		this.ensureStarted();
		return this.engine?.trash() ?? [];
	}

	async restore(rid: string): Promise<boolean> {
		this.ensureStarted();
		return this.engine ? this.engine.restore(rid) : false;
	}

	async syncNow(): Promise<void> {
		this.ensureStarted();
		await this.engine?.sync();
	}
}

interface SyncGlobal {
	__lhSyncService?: SyncService;
}

export function syncService(): SyncService {
	const g = globalThis as typeof globalThis & SyncGlobal;
	return (g.__lhSyncService ??= new SyncService());
}
