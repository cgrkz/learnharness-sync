"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CLAUDE_CODE_MINIMUM_VERSION, type ClaudeCodeStatus, type UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";
import { claudeCodeAccountText, useAndroidShell } from "@/lib/android-shell";

export function claudeCodeStatusLabel(status: ClaudeCodeStatus | null): string {
	switch (status?.state) {
		case "not-found": return "Not found";
		case "meets-minimum": return `Version ${status.version} · meets minimum`;
		case "update-required": return `Version ${status.version} · update required`;
		default: return "Version could not be checked";
	}
}

export function ClaudeCodeInstallationStatus() {
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<ClaudeCodeStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				setEnabled(body.settings?.claudeCode?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load Claude Code settings.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "claudeCode") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/claudeCode", { method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.claudeCode?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.claudeCode.enabled);
				notifySettingsSaved("claudeCode");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save Claude Code settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const refresh = useCallback(async () => {
		if (!enabled) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const response = await fetch("/api/claude-code", { cache: "no-store", signal: controller.signal, headers: { "x-learnharness-claude-code": "1" } });
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as ClaudeCodeStatus;
			if (!["not-found", "meets-minimum", "update-required", "version-unchecked"].includes(value.state)
				|| value.minimumVersion !== CLAUDE_CODE_MINIMUM_VERSION
				|| (value.version !== null && (typeof value.version !== "string" || !/^\d+\.\d+\.\d+$/.test(value.version)))) throw new Error("invalid status");
			if (!controller.signal.aborted) setStatus(value);
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled]);
	useEffect(() => {
		if (enabled) void refresh();
		else { request.current?.abort(); setStatus(null); setBusy(false); }
		return () => request.current?.abort();
	}, [enabled, refresh]);
	const android = useAndroidShell();

	return <div className="space-y-2" data-testid="claude-code-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Claude Code</span>
			<Toggle label="Claude Code" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? "Checking…" : claudeCodeStatusLabel(status)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh()} data-testid="claude-code-check-again">Check again</Button>
			</div>
			{android ? <AndroidClaudeCodeSetup status={status} onChanged={() => void refresh()} />
				: <p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">Install and authenticate Claude Code in your terminal, then select a Claude Code model here.</strong> LearnHarness starts it when needed—no background process required.</p>}
			<p className="text-xs leading-relaxed text-muted-foreground">Checks installation/version only—not authentication, model access, or quota. Claude Code controls billing. Requires v{CLAUDE_CODE_MINIMUM_VERSION}+. <a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">Setup ↗</a></p>
			<p className="text-xs leading-relaxed text-muted-foreground">Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.</p>
		</>}
	</div>;
}

/** Android: no terminal, so the shell installs Anthropic's official CLI and
 *  runs its sign-in (android/ClaudeCode.kt). Same CLI, same billing. */
function AndroidClaudeCodeSetup({ status, onChanged }: { status: ClaudeCodeStatus | null; onChanged: () => void }) {
	const [progress, setProgress] = useState<{ received: number; total: number } | null>(null);
	const [working, setWorking] = useState<"install" | "sign-in" | "account" | null>(null);
	const [message, setMessage] = useState<string | null>(null);
	const [account, setAccount] = useState<string | null>(null);
	const bridge = typeof window === "undefined" ? undefined : window.lh?.claudeCode;
	const installed = status !== null && status.state !== "not-found";

	const readAccount = useCallback(async () => {
		if (!bridge) return;
		setWorking("account");
		try {
			setAccount(claudeCodeAccountText(await bridge.account()));
		} catch {
			setAccount(null);
		} finally {
			setWorking(null);
		}
	}, [bridge]);
	useEffect(() => { if (installed) void readAccount(); }, [installed, readAccount]);

	if (!bridge) return null;
	const install = async () => {
		setWorking("install");
		setMessage(null);
		const off = bridge.onProgress(setProgress);
		try {
			const { version, upToDate } = await bridge.install();
			setMessage(upToDate ? `Claude Code ${version} is the latest version.` : `Installed Claude Code ${version}.`);
			onChanged();
		} catch (e) {
			setMessage(e instanceof Error ? e.message : "Couldn't install Claude Code.");
		} finally {
			off();
			setProgress(null);
			setWorking(null);
		}
	};
	const signIn = async () => {
		setWorking("sign-in");
		setMessage("Finish signing in in your browser…");
		try {
			const result = await bridge.signIn();
			setMessage(result.text || "Signed in.");
		} catch (e) {
			setMessage(e instanceof Error ? e.message : "Sign-in didn't finish.");
		} finally {
			setWorking(null);
			void readAccount();
		}
	};
	const mb = (n: number) => `${Math.round(n / 1_000_000)} MB`;

	return <div className="space-y-2" data-testid="claude-code-android">
		<p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">LearnHarness installs Claude Code on this phone and runs its sign-in here, then you select a Claude Code model.</strong> It downloads Anthropic&apos;s official Linux build (about 180 MB) from the npm registry and checks it against the registry&apos;s checksum.</p>
		<div className="flex flex-wrap items-center gap-3">
			<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={working !== null} onClick={() => void install()} data-testid="claude-code-install">
				{installed ? "Update Claude Code" : "Install Claude Code"}
			</Button>
			{installed && <Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={working !== null} onClick={() => void signIn()} data-testid="claude-code-sign-in">Sign in</Button>}
		</div>
		{working === "install" && <p role="status" className="text-xs text-muted-foreground" data-testid="claude-code-progress">
			{progress && progress.total > 0 ? `Downloading… ${mb(progress.received)} of ${mb(progress.total)}` : "Downloading…"}
		</p>}
		{message && <p role="status" className="whitespace-pre-line text-xs text-muted-foreground" data-testid="claude-code-message">{message}</p>}
		{installed && account && <p className="whitespace-pre-line text-xs text-muted-foreground" data-testid="claude-code-account">{account}</p>}
	</div>;
}

