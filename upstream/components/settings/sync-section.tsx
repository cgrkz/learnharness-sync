"use client";
/**
 * Settings → Sync (sync/DESIGN.md): sign in with Google, the passphrase
 * (set on the first device, entered once on each other one), then status,
 * devices, recently deleted lessons, passphrase change and sign-out.
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { BrailleSpinner } from "@/components/braille-spinner";
import { useOptionalServerEvent } from "@/components/server-events";
import { SettingsGroup, SettingsRow, Toggle } from "./controls.tsx";
import { useAndroidShell } from "@/lib/android-shell";

interface Overview {
	configured: { relay: boolean; google: boolean; dev: boolean };
	signedIn: boolean;
	unlocked: boolean;
	email: string | null;
	deviceName: string | null;
	status: { phase: "idle" | "syncing" | "offline" | "signed-out" | "error"; lastSyncAt: number | null; error: string | null } | null;
	signingIn: boolean;
}
interface Device { id: string; name: string; platform: string; lastSeenAt: number }
interface TrashEntry { rid: string; title: string; deletedAt: number }

// A fixed height, not flex-1: in these column forms flex-1 collapsed the box to its text line. Taller on phones (touch).
const field = "h-8 w-full min-w-0 shrink-0 rounded-sm border border-border bg-background px-2 text-sm text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50 max-md:h-10 max-md:text-base";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(path, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
	const json = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(json.error ?? "Sync failed. Try again.");
	return json;
}

export function relativeTime(at: number | null, now = Date.now()): string {
	if (!at) return "never";
	const s = Math.max(0, Math.round((now - at) / 1000));
	if (s < 45) return "just now";
	if (s < 3600) return `${Math.round(s / 60)} min ago`;
	if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
	return new Date(at).toLocaleDateString();
}

export function syncStatusText(o: Overview, now = Date.now()): string {
	const st = o.status;
	if (!st) return "Starting…";
	switch (st.phase) {
		case "syncing": return "Syncing…";
		case "offline": return `Offline — changes sync when you're back online. Last synced ${relativeTime(st.lastSyncAt, now)}.`;
		case "signed-out": return "This device was removed from sync. Sign in again.";
		case "error": return `Sync hit a problem: ${st.error ?? "unknown"}`;
		default: return `Up to date · synced ${relativeTime(st.lastSyncAt, now)}`;
	}
}

export function SyncSection() {
	const [overview, setOverview] = useState<Overview | null>(null);
	const [error, setError] = useState<string | null>(null);
	const refresh = useCallback(() => {
		void call<Overview>("GET", "/api/sync").then(setOverview).catch((e: Error) => setError(e.message));
	}, []);
	useEffect(refresh, [refresh]);
	useOptionalServerEvent("sync-status", refresh);

	if (!overview) return <p className="text-xs text-muted-foreground">{error ?? "Loading…"}</p>;
	if (!overview.configured.relay) {
		return <p className="text-sm text-muted-foreground" data-testid="sync-unconfigured">This build of LearnHarness has no sync relay configured.</p>;
	}
	return (
		<div className="flex flex-col gap-3" data-testid="sync-section">
			{!overview.signedIn ? <SignIn overview={overview} onChange={refresh} />
				: !overview.unlocked ? <Passphrase overview={overview} onChange={refresh} />
					: <Signed overview={overview} onChange={refresh} />}
		</div>
	);
}

function SignIn({ overview, onChange }: { overview: Overview; onChange: () => void }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const google = async () => {
		setBusy(true);
		setError(null);
		try {
			const { authUrl } = await call<{ authUrl: string }>("POST", "/api/sync/google");
			// The phone's bridge opens the browser directly (a window.open after
			// a network round-trip can be blocked as a popup); the Mac shell
			// routes window.open to the browser.
			const bridge = (window as { lh?: { openExternal?: (url: string) => unknown } }).lh;
			if (bridge?.openExternal) void bridge.openExternal(authUrl);
			else window.open(authUrl, "_blank", "noopener");
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setBusy(false);
			onChange();
		}
	};
	const dev = async () => {
		setBusy(true);
		setError(null);
		try {
			await call("POST", "/api/sync/dev");
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setBusy(false);
			onChange();
		}
	};
	return (
		<>
			<p className="font-prose text-(length:--lh-prose-size)">Keep your lessons, knowledge graph and appearance in step between your devices.</p>
			<p className="text-xs text-muted-foreground">Everything is end-to-end encrypted with a passphrase only you know. Model choices and API keys stay on each device.</p>
			<div className="flex flex-wrap items-center gap-2">
				{overview.configured.google && (
					<Button type="button" size="sm" className="cursor-pointer" disabled={busy} onClick={() => void google()} data-testid="sync-google">
						{busy && <BrailleSpinner label="Opening Google" />}Sign in with Google
					</Button>
				)}
				{overview.configured.dev && (
					<Button type="button" size="sm" variant="outline" className="cursor-pointer" disabled={busy} onClick={() => void dev()} data-testid="sync-dev">Sign in (test relay)</Button>
				)}
			</div>
			{overview.signingIn && <p role="status" className="text-xs text-muted-foreground">Finish signing in in your browser, then come back here.</p>}
			{error && <p role="alert" className="text-xs text-error">{error}</p>}
		</>
	);
}

function Passphrase({ overview, onChange }: { overview: Overview; onChange: () => void }) {
	const [exists, setExists] = useState<boolean | null>(null);
	const [pass, setPass] = useState("");
	const [confirm, setConfirm] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		void call<{ exists: boolean }>("GET", "/api/sync/passphrase").then((r) => setExists(r.exists)).catch((e: Error) => setError(e.message));
	}, []);
	const creating = exists === false;
	const submit = async () => {
		setError(null);
		if (creating && pass !== confirm) return setError("The two passphrases don't match.");
		setBusy(true);
		try {
			await call("POST", "/api/sync/passphrase", { passphrase: pass });
			setPass("");
			setConfirm("");
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setBusy(false);
			onChange();
		}
	};
	return (
		<form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void submit(); }} data-testid="sync-passphrase">
			<p className="text-xs text-muted-foreground">Signed in as {overview.email} on {overview.deviceName}.</p>
			{exists === null ? <p className="text-xs text-muted-foreground">{error ?? "Checking…"}</p> : (
				<>
					<p className="font-prose text-(length:--lh-prose-size)">{creating ? "Choose a sync passphrase" : "Enter your sync passphrase"}</p>
					<p className="text-xs text-muted-foreground">
						{creating
							? "It encrypts everything before it leaves this device. Write it down: nobody can recover it, and you'll enter it once on each device."
							: "The one you chose on your first device."}
					</p>
					<input type="password" autoComplete={creating ? "new-password" : "current-password"} className={field} placeholder="Passphrase (8+ characters)" aria-label="Sync passphrase" value={pass} onChange={(e) => setPass(e.target.value)} data-testid="sync-passphrase-input" />
					{creating && <input type="password" autoComplete="new-password" className={field} placeholder="Type it again" aria-label="Confirm sync passphrase" value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
					<div className="flex items-center gap-2">
						<Button type="submit" size="sm" className="cursor-pointer" disabled={busy || pass.length < 8} data-testid="sync-passphrase-submit">
							{busy && <BrailleSpinner label="Unlocking" />}{creating ? "Set passphrase" : "Unlock"}
						</Button>
						<Button type="button" size="sm" variant="ghost" className="cursor-pointer" onClick={() => void call("POST", "/api/sync/sign-out").finally(onChange)}>Sign out</Button>
					</div>
				</>
			)}
			{error && exists !== null && <p role="alert" className="text-xs text-error">{error}</p>}
		</form>
	);
}

function Signed({ overview, onChange }: { overview: Overview; onChange: () => void }) {
	const [devices, setDevices] = useState<{ devices: Device[]; current: string } | null>(null);
	const [trash, setTrash] = useState<TrashEntry[] | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [changing, setChanging] = useState(false);
	const load = useCallback(() => {
		void call<{ devices: Device[]; current: string }>("GET", "/api/sync/devices").then(setDevices).catch(() => {});
		void call<{ trash: TrashEntry[] }>("GET", "/api/sync/trash").then((r) => setTrash(r.trash)).catch(() => {});
	}, []);
	useEffect(load, [load]);
	useOptionalServerEvent("sync-status", load);
	const act = async (fn: () => Promise<unknown>) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setBusy(false);
			load();
			onChange();
		}
	};
	const syncing = overview.status?.phase === "syncing";
	return (
		<>
			<SettingsRow label="Status" hint={<span data-testid="sync-status">{syncStatusText(overview)}</span>} testid="row-sync-status">
				<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={busy || syncing} onClick={() => void act(() => call("POST", "/api/sync/now"))} data-testid="sync-now">
					{syncing && <BrailleSpinner label="Syncing" />}Sync now
				</Button>
			</SettingsRow>
			<SettingsRow label="Account" hint={`${overview.email} · this device is "${overview.deviceName}"`}>
				<Button type="button" size="xs" variant="ghost" className="cursor-pointer" disabled={busy} onClick={() => { if (window.confirm("Stop syncing on this device? Its lessons stay here.")) void act(() => call("POST", "/api/sync/sign-out")); }} data-testid="sync-sign-out">Sign out</Button>
			</SettingsRow>
			{error && <p role="alert" className="text-xs text-error">{error}</p>}

			<SettingsGroup label="Devices" testid="sync-devices">
				{!devices ? <p className="text-xs text-muted-foreground">Loading…</p> : devices.devices.map((d) => (
					<SettingsRow key={d.id} label={d.id === devices.current ? `${d.name} (this device)` : d.name} hint={`${d.platform === "android" ? "Android" : d.platform === "darwin" ? "macOS" : d.platform} · last seen ${relativeTime(d.lastSeenAt)}`}>
						{d.id !== devices.current && (
							<Button type="button" size="xs" variant="ghost" className="cursor-pointer" disabled={busy}
								onClick={() => { if (window.confirm(`Remove ${d.name} from sync? It stops syncing until it signs in again.`)) void act(() => call("DELETE", `/api/sync/devices/${d.id}`)); }}>Remove</Button>
						)}
					</SettingsRow>
				))}
			</SettingsGroup>

			<SettingsGroup label="Recently deleted" testid="sync-trash">
				{!trash ? <p className="text-xs text-muted-foreground">Loading…</p>
					: trash.length === 0 ? <p className="text-xs text-muted-foreground">Nothing deleted in the last 30 days.</p>
						: trash.map((t) => (
							<SettingsRow key={t.rid} label={t.title} hint={`Deleted ${relativeTime(t.deletedAt)} · kept for 30 days`}>
								<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={busy} onClick={() => void act(() => call("POST", `/api/sync/trash/${t.rid}`))}>Restore</Button>
							</SettingsRow>
						))}
			</SettingsGroup>

			<FilesGroup />

			<SettingsGroup label="Passphrase" testid="sync-change-passphrase">
				{changing ? <ChangePassphrase onDone={() => setChanging(false)} /> : (
					<SettingsRow label="Change passphrase" hint="Every device keeps working; others ask for the new one only if they sign in again.">
						<Button type="button" size="xs" variant="outline" className="cursor-pointer" onClick={() => setChanging(true)}>Change…</Button>
					</SettingsRow>
				)}
			</SettingsGroup>
		</>
	);
}

function ChangePassphrase({ onDone }: { onDone: () => void }) {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [confirm, setConfirm] = useState("");
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
	const submit = async () => {
		if (next !== confirm) return setMessage({ error: true, text: "The new passphrases don't match." });
		setBusy(true);
		setMessage(null);
		try {
			await call("PUT", "/api/sync/passphrase", { current, next });
			setMessage({ error: false, text: "Passphrase changed." });
			setCurrent("");
			setNext("");
			setConfirm("");
		} catch (e) {
			setMessage({ error: true, text: (e as Error).message });
		} finally {
			setBusy(false);
		}
	};
	return (
		<form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
			<input type="password" autoComplete="current-password" className={field} placeholder="Current passphrase" aria-label="Current passphrase" value={current} onChange={(e) => setCurrent(e.target.value)} />
			<input type="password" autoComplete="new-password" className={field} placeholder="New passphrase (8+ characters)" aria-label="New passphrase" value={next} onChange={(e) => setNext(e.target.value)} />
			<input type="password" autoComplete="new-password" className={field} placeholder="Type the new one again" aria-label="Confirm new passphrase" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
			<div className="flex items-center gap-2">
				<Button type="submit" size="sm" className="cursor-pointer" disabled={busy || next.length < 8 || !current}>{busy && <BrailleSpinner label="Changing" />}Change passphrase</Button>
				<Button type="button" size="sm" variant="ghost" className="cursor-pointer" onClick={onDone}>Done</Button>
			</div>
			{message && <p role={message.error ? "alert" : "status"} className={`text-xs ${message.error ? "text-error" : "text-muted-foreground"}`}>{message.text}</p>}
		</form>
	);
}

/** Files the tutor opened sync on demand; on the phone, big ones can wait for Wi-Fi. */
function FilesGroup() {
	const android = useAndroidShell();
	const [wifiOnly, setWifiOnly] = useState<boolean | null>(null);
	useEffect(() => {
		void call<{ wifiOnlyBigFiles: boolean }>("GET", "/api/sync/preferences").then((p) => setWifiOnly(p.wifiOnlyBigFiles)).catch(() => {});
	}, []);
	return (
		<SettingsGroup label="Files" testid="sync-files">
			<p className="text-xs text-muted-foreground">Files the tutor opened sync too, and download on your other device when a lesson needs them (up to 45 MB each).</p>
			{android && wifiOnly !== null && (
				<SettingsRow label="Wi-Fi only for big files" hint="Files over 10 MB wait for Wi-Fi instead of using mobile data." testid="row-sync-wifi-only">
					<Toggle checked={wifiOnly} label="Wi-Fi only for big files" onChange={(on) => {
						setWifiOnly(on);
						void call<{ wifiOnlyBigFiles: boolean }>("PUT", "/api/sync/preferences", { wifiOnlyBigFiles: on }).then((p) => setWifiOnly(p.wifiOnlyBigFiles)).catch(() => setWifiOnly(!on));
					}} />
				</SettingsRow>
			)}
		</SettingsGroup>
	);
}
