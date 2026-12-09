/**
 * The sync engine (sync/DESIGN.md "Sync engine"): one cycle pulls what other
 * devices wrote, applies it to this device's data directory, then pushes
 * what changed here. Units, encryption and the relay are separate modules;
 * this file owns the rules:
 *
 *  - unchanged here since the last sync → take the remote version;
 *  - a lesson changed on both devices → keep both: the remote copy keeps
 *    its place, this device's version becomes "<title> (from <device>)";
 *  - graph lines are immutable (they merge as a set; removals are tombstones);
 *  - other units → last writer wins;
 *  - a lesson with a reply running here is neither pushed nor overwritten
 *    until the reply settles, and this device holds the relay lease.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { open, recordIdFor, seal, type SyncKeys } from "./crypto.ts";
import type { Attachments } from "./attachments.ts";
import type { LocalData } from "./local.ts";
import { OfflineError, type RelayClient, type RelayLease, type RelayRecord, type RelayWrite, SignedOutError } from "./relay-client.ts";

export const LEASE_TTL_MS = 120_000;
const BATCH_COUNT = 100;
const BATCH_CHARS = 6 * 1024 * 1024;

/** What a record decrypts to: the unit, its value, when and where it was written. */
interface Envelope {
	u: string;
	v: unknown;
	t: number;
	d: string;
}

interface UnitState {
	rid: string;
	rev: number;
	/** Hash of the content last synced; null = deleted. */
	hash: string | null;
	/** Lesson title, remembered for the trash list. */
	title?: string;
}

export interface TrashEntry {
	rid: string;
	unit: string;
	title: string;
	deletedAt: number;
}

interface StateFile {
	v: 1;
	cursor: number;
	units: Record<string, UnitState>;
	trash: Record<string, TrashEntry>;
	deferred: RelayRecord[];
}

export type SyncPhase = "idle" | "syncing" | "offline" | "signed-out" | "error";

export interface SyncStatus {
	phase: SyncPhase;
	lastSyncAt: number | null;
	error: string | null;
	/** Lessons with a reply running on another device: chat id → device id. */
	busyElsewhere: Record<string, string>;
}

export interface EngineDeps {
	local: LocalData;
	relay: RelayClient;
	keys: SyncKeys;
	deviceId: string;
	/** Shown in conflict copies: "… (from Phone)". */
	deviceName: string;
	/** Where per-device sync state lives (never synced). */
	stateFile: string;
	/** True while a reply runs in this chat on THIS device. */
	isBusy: (chatId: string) => boolean;
	/** Tells the app what changed so open screens refresh. */
	onApplied: (change: { chats: string[]; listChanged: boolean; graph: boolean; settings: boolean }) => void;
	onStatus?: (status: SyncStatus) => void;
	/** Uploads the files the tutor opened here (phase 2). */
	attachments?: Attachments;
	now?: () => number;
}

const chatIdOf = (unit: string) => (unit.startsWith("chat:") ? unit.slice(5) : null);

export class SyncEngine {
	private readonly deps: EngineDeps;
	private state: StateFile;
	private readonly unitByRid = new Map<string, string>();
	private running: Promise<void> | null = null;
	private again = false;
	private heldLeases = new Set<string>();
	private remoteLeases: RelayLease[] = [];
	status: SyncStatus = { phase: "idle", lastSyncAt: null, error: null, busyElsewhere: {} };

	constructor(deps: EngineDeps) {
		this.deps = deps;
		this.state = this.loadState();
		for (const [unit, s] of Object.entries(this.state.units)) this.unitByRid.set(s.rid, unit);
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	// ── State ──────────────────────────────────────────────────────────────

	private loadState(): StateFile {
		try {
			const parsed = JSON.parse(fs.readFileSync(this.deps.stateFile, "utf-8")) as StateFile;
			if (parsed.v === 1) return { ...parsed, trash: parsed.trash ?? {}, deferred: parsed.deferred ?? [] };
		} catch {
			// First run on this device.
		}
		return { v: 1, cursor: 0, units: {}, trash: {}, deferred: [] };
	}

	private saveState(): void {
		fs.mkdirSync(path.dirname(this.deps.stateFile), { recursive: true });
		writeFileAtomicSync(this.deps.stateFile, JSON.stringify(this.state), { mode: 0o600 });
	}

	private setUnit(unit: string, s: UnitState): void {
		this.state.units[unit] = s;
		this.unitByRid.set(s.rid, unit);
	}

	trash(): TrashEntry[] {
		return Object.values(this.state.trash).sort((a, b) => b.deletedAt - a.deletedAt);
	}

	// ── The cycle ───────────────────────────────────────────────────────────

	/** Run one sync cycle (coalesces: a call during a cycle runs one more after it). */
	sync(): Promise<void> {
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.running = (async () => {
			try {
				do {
					this.again = false;
					await this.cycle();
				} while (this.again);
			} finally {
				this.running = null;
			}
		})();
		return this.running;
	}

	private setStatus(patch: Partial<SyncStatus>): void {
		this.status = { ...this.status, ...patch };
		this.deps.onStatus?.(this.status);
	}

	private async cycle(): Promise<void> {
		this.setStatus({ phase: "syncing" });
		const applied = { chats: new Set<string>(), listChanged: false, graph: false, settings: false };
		try {
			await this.pull(applied);
			await this.deps.attachments?.publish();
			await this.push(applied);
			await this.updateLeases();
			this.setStatus({ phase: "idle", lastSyncAt: this.now(), error: null });
		} catch (err) {
			if (err instanceof OfflineError) this.setStatus({ phase: "offline", error: err.message });
			else if (err instanceof SignedOutError) this.setStatus({ phase: "signed-out", error: err.message });
			else this.setStatus({ phase: "error", error: (err as Error).message });
			if (!(err instanceof OfflineError)) console.error("[sync]", err);
		} finally {
			this.saveState();
			if (applied.chats.size || applied.listChanged || applied.graph || applied.settings) {
				this.deps.onApplied({ chats: [...applied.chats], listChanged: applied.listChanged, graph: applied.graph, settings: applied.settings });
			}
		}
	}

	// ── Pull ────────────────────────────────────────────────────────────────

	private async pull(applied: Applied): Promise<void> {
		// Records held back while a reply was running here.
		const deferred = this.state.deferred;
		this.state.deferred = [];
		for (const record of deferred) this.applyRemote(record, applied);
		for (;;) {
			const page = await this.deps.relay.changes(this.state.cursor);
			for (const record of page.records) this.applyRemote(record, applied);
			this.state.cursor = page.cursor;
			this.remoteLeases = page.leases;
			this.saveState();
			if (!page.more) break;
		}
		const busy: Record<string, string> = {};
		for (const lease of this.remoteLeases) {
			if (lease.deviceId === this.deps.deviceId) continue;
			const chatId = chatIdOf(this.unitByRid.get(lease.id) ?? "");
			if (chatId) busy[chatId] = lease.deviceId;
		}
		this.setStatus({ busyElsewhere: busy });
	}

	private currentHash(unit: string): string | null {
		const value = this.deps.local.read(unit);
		return value === undefined ? null : this.deps.local.hashValue(unit, value);
	}

	private applyRemote(record: RelayRecord, applied: Applied): void {
		const known = this.unitByRid.get(record.id);
		const knownState = known ? this.state.units[known] : undefined;
		// Our own write coming back, or something already applied.
		if (knownState && knownState.rev >= record.rev) return;
		if (record.payload === null) {
			// A purged tombstone (trash emptied after 30 days): forget it.
			delete this.state.trash[record.id];
			if (known) this.setUnit(known, { rid: record.id, rev: record.rev, hash: null });
			return;
		}
		let envelope: Envelope;
		try {
			envelope = open<Envelope>(this.deps.keys, record.id, record.payload);
		} catch (err) {
			console.error(`[sync] skipping unreadable record ${record.id}:`, (err as Error).message);
			return;
		}
		const unit = envelope.u;
		const chatId = chatIdOf(unit);
		if (chatId && this.deps.isBusy(chatId)) {
			this.state.deferred = [...this.state.deferred.filter((r) => r.id !== record.id), record];
			return;
		}
		const base = this.state.units[unit];
		const localHash = this.currentHash(unit);
		const changedHere = base ? localHash !== base.hash : localHash !== null;
		const title = chatId ? String((envelope.v as { title?: unknown } | null)?.title ?? "Untitled session") : undefined;

		if (record.deleted) {
			if (chatId) this.state.trash[record.id] = { rid: record.id, unit, title: title!, deletedAt: record.updatedAt };
			if (!changedHere) {
				if (localHash !== null) {
					this.deps.local.remove(unit);
					this.markApplied(unit, applied, true);
				}
				this.setUnit(unit, { rid: record.id, rev: record.rev, hash: null, title });
			} else {
				// Edited here after it was deleted elsewhere: keep it (the next
				// push restores it on the other devices).
				this.setUnit(unit, { rid: record.id, rev: record.rev, hash: null, title });
			}
			return;
		}

		delete this.state.trash[record.id];
		const remoteHash = this.deps.local.hashValue(unit, envelope.v);
		if (localHash === remoteHash) {
			this.setUnit(unit, { rid: record.id, rev: record.rev, hash: remoteHash, title });
			return;
		}
		if (!changedHere) {
			this.deps.local.write(unit, envelope.v);
			this.setUnit(unit, { rid: record.id, rev: record.rev, hash: remoteHash, title });
			this.markApplied(unit, applied, localHash === null);
			return;
		}
		this.resolveConflict(unit, record, envelope, remoteHash, applied, title);
	}

	private resolveConflict(unit: string, record: RelayRecord, envelope: Envelope, remoteHash: string, applied: Applied, title?: string): void {
		const chatId = chatIdOf(unit);
		if (chatId) {
			// Keep both: this device's version moves to a new lesson.
			const mine = this.deps.local.read(unit) as Record<string, unknown> | undefined;
			if (mine) {
				const copyId = `chat_${this.now().toString(36)}_${randomUUID().slice(0, 8)}`;
				this.deps.local.write(`chat:${copyId}`, { ...mine, id: copyId, title: `${String(mine.title ?? "Untitled session")} (from ${this.deps.deviceName})` });
				applied.chats.add(copyId);
				applied.listChanged = true;
			}
			this.deps.local.write(unit, envelope.v);
			this.setUnit(unit, { rid: record.id, rev: record.rev, hash: remoteHash, title });
			this.markApplied(unit, applied, true);
			return;
		}
		// Everything else: last writer wins.
		const localTime = this.deps.local.modifiedAt(unit);
		if (envelope.t >= localTime) {
			this.deps.local.write(unit, envelope.v);
			this.setUnit(unit, { rid: record.id, rev: record.rev, hash: remoteHash });
			this.markApplied(unit, applied, false);
		} else {
			// Ours is newer: adopt their revision so the next push replaces it.
			this.setUnit(unit, { rid: record.id, rev: record.rev, hash: remoteHash });
			this.again = true;
		}
	}

	private markApplied(unit: string, applied: Applied, listChanged: boolean): void {
		const chatId = chatIdOf(unit);
		if (chatId) {
			applied.chats.add(chatId);
			if (listChanged) applied.listChanged = true;
		} else if (unit.startsWith("line:") || unit.startsWith("source:") || unit.startsWith("file:graph/")) {
			applied.graph = true;
		} else if (unit === "settings" || unit.startsWith("file:")) {
			applied.settings = true;
		}
		// A changed title or a new lesson changes the list as well.
		if (chatId) applied.listChanged = true;
	}

	// ── Push ────────────────────────────────────────────────────────────────

	private async push(applied: Applied): Promise<void> {
		const current = this.deps.local.scan();
		const pending: { write: RelayWrite; unit: string; hash: string | null; title?: string }[] = [];
		for (const [unit, hash] of current) {
			const chatId = chatIdOf(unit);
			if (chatId && this.deps.isBusy(chatId)) continue;
			const s = this.state.units[unit];
			if (s && s.hash === hash) continue;
			const value = this.deps.local.read(unit);
			if (value === undefined) continue;
			const rid = s?.rid ?? recordIdFor(this.deps.keys, unit);
			const envelope: Envelope = { u: unit, v: value, t: this.now(), d: this.deps.deviceName };
			const title = chatId ? String((value as { title?: unknown }).title ?? "Untitled session") : undefined;
			pending.push({ write: { id: rid, baseRev: s?.rev ?? 0, payload: seal(this.deps.keys, rid, envelope) }, unit, hash, title });
		}
		for (const [unit, s] of Object.entries(this.state.units)) {
			if (s.hash === null || current.has(unit)) continue;
			// Gone here since the last sync: a deletion (the relay keeps the last copy as trash).
			pending.push({ write: { id: s.rid, baseRev: s.rev, deleted: true, payload: null }, unit, hash: null, title: s.title });
		}
		let batch: typeof pending = [];
		let chars = 0;
		const flush = async () => {
			if (!batch.length) return;
			const results = await this.deps.relay.putRecords(batch.map((p) => p.write));
			results.forEach((result, i) => {
				const item = batch[i]!;
				if (result.ok) {
					this.setUnit(item.unit, { rid: item.write.id, rev: result.rev, hash: item.hash, title: item.title });
					if (item.write.deleted && chatIdOf(item.unit)) {
						this.state.trash[item.write.id] = { rid: item.write.id, unit: item.unit, title: item.title ?? "Untitled session", deletedAt: this.now() };
					}
				} else if (result.current) {
					// Someone wrote first: treat theirs as incoming, then retry ours next cycle.
					this.applyRemote(result.current, applied);
					this.again = true;
				}
			});
			this.saveState();
			batch = [];
			chars = 0;
		};
		for (const item of pending) {
			const size = item.write.payload?.length ?? 0;
			if (batch.length >= BATCH_COUNT || (batch.length > 0 && chars + size > BATCH_CHARS)) await flush();
			batch.push(item);
			chars += size;
		}
		await flush();
	}

	// ── Leases ──────────────────────────────────────────────────────────────

	private async updateLeases(): Promise<void> {
		const wanted = new Set<string>();
		for (const [unit, s] of Object.entries(this.state.units)) {
			const chatId = chatIdOf(unit);
			if (chatId && this.deps.isBusy(chatId)) wanted.add(s.rid);
		}
		for (const rid of wanted) await this.deps.relay.putLease(rid, LEASE_TTL_MS);
		for (const rid of this.heldLeases) if (!wanted.has(rid)) await this.deps.relay.deleteLease(rid);
		this.heldLeases = wanted;
	}

	/** True while any reply runs here (the scheduler heartbeats the lease). */
	holdsLeases(): boolean {
		return this.heldLeases.size > 0;
	}

	// ── Trash ───────────────────────────────────────────────────────────────

	/** Bring a deleted lesson back on every device. */
	async restore(rid: string): Promise<boolean> {
		const entry = this.state.trash[rid];
		if (!entry) return false;
		const record = await this.deps.relay.record(rid);
		if (!record?.payload) {
			delete this.state.trash[rid];
			this.saveState();
			return false;
		}
		const envelope = open<Envelope>(this.deps.keys, rid, record.payload);
		this.deps.local.write(envelope.u, envelope.v);
		// Revision of the tombstone, no hash: the next push uploads it live again.
		this.setUnit(envelope.u, { rid, rev: record.rev, hash: null, title: entry.title });
		delete this.state.trash[rid];
		this.saveState();
		const chatId = chatIdOf(envelope.u);
		this.deps.onApplied({ chats: chatId ? [chatId] : [], listChanged: true, graph: false, settings: false });
		await this.sync();
		return true;
	}
}

type Applied = { chats: Set<string>; listChanged: boolean; graph: boolean; settings: boolean };
