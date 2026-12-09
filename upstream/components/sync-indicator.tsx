"use client";
/**
 * The sidebar's sync status (sync/DESIGN.md "App"): synced / syncing /
 * offline / locked / a problem. Hidden when this device isn't signed in.
 * Tapping it opens Settings → Sync.
 */
import { useCallback, useEffect, useState } from "react";
import { CircleAlertIcon, CloudCheckIcon, CloudOffIcon, LockIcon, RefreshCwIcon } from "lucide-react";
import { useOptionalServerEvent } from "@/components/server-events";

interface Overview {
	signedIn: boolean;
	unlocked: boolean;
	status: { phase: string; lastSyncAt?: number | null } | null;
}

export function syncIndicatorState(o: Overview | null): { label: string; kind: "synced" | "syncing" | "offline" | "locked" | "problem" } | null {
	if (!o?.signedIn) return null;
	if (!o.unlocked) return { label: "Locked", kind: "locked" };
	switch (o.status?.phase) {
		// Background cycles every 30 s aren't announced (no flicker), so a
		// fetch that lands mid-cycle would stick on "Syncing": only a
		// device's first sync shows as syncing.
		case "syncing": return o.status.lastSyncAt ? { label: "Synced", kind: "synced" } : { label: "Syncing", kind: "syncing" };
		case "offline": return { label: "Offline", kind: "offline" };
		case "error":
		case "signed-out": return { label: "Sync issue", kind: "problem" };
		default: return { label: "Synced", kind: "synced" };
	}
}

export function SyncIndicator({ onOpen }: { onOpen: () => void }) {
	const [overview, setOverview] = useState<Overview | null>(null);
	const refresh = useCallback(() => {
		void fetch("/api/sync").then((r) => (r.ok ? r.json() : null)).then((o: Overview | null) => setOverview(o)).catch(() => {});
	}, []);
	useEffect(refresh, [refresh]);
	useOptionalServerEvent("sync-status", refresh);
	const state = syncIndicatorState(overview);
	if (!state) return null;
	const Icon = { synced: CloudCheckIcon, syncing: RefreshCwIcon, offline: CloudOffIcon, locked: LockIcon, problem: CircleAlertIcon }[state.kind];
	return (
		<button
			type="button"
			onClick={onOpen}
			data-testid="sync-indicator"
			data-sync-state={state.kind}
			aria-label={`Sync: ${state.label}`}
			className={`flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground ${state.kind === "problem" ? "text-error" : ""}`}
		>
			<Icon aria-hidden className={`size-3.5 ${state.kind === "syncing" ? "animate-spin" : ""}`} />
			<span>{state.label}</span>
		</button>
	);
}

/** In a lesson: a reply to it is running on another device (sync lease).
 *  Answering here meanwhile would split the lesson into two copies. */
export function SyncBusyBanner({ chatId }: { chatId: string }) {
	const [busy, setBusy] = useState(false);
	const refresh = useCallback(() => {
		void fetch("/api/sync")
			.then((r) => (r.ok ? r.json() : null))
			.then((o: { status?: { busyElsewhere?: Record<string, string> } | null } | null) => setBusy(Boolean(o?.status?.busyElsewhere?.[chatId])))
			.catch(() => {});
	}, [chatId]);
	useEffect(refresh, [refresh]);
	useOptionalServerEvent("sync-status", refresh);
	if (!busy) return null;
	return (
		<div role="status" data-testid="sync-busy-banner" className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
			<RefreshCwIcon aria-hidden className="size-3.5 shrink-0 animate-spin" />
			<span>A reply is running on your other device. This lesson updates when it finishes.</span>
		</div>
	);
}
