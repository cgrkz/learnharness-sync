"use client";

import { useSyncExternalStore } from "react";

/** The Android app's WebView appends this token to its user agent. */
export const ANDROID_SHELL_UA = "LearnHarnessAndroid";

const noSubscribe = () => () => {};

/** The Android shell's Claude Code helper (android/ClaudeCode.kt): a phone has
 *  no terminal to install or sign in to the CLI, so the shell does both. */
export type AndroidClaudeCodeBridge = {
	install: () => Promise<{ version: string; upToDate?: boolean }>;
	signIn: () => Promise<{ ok: boolean; text?: string }>;
	account: () => Promise<{ installed: boolean; code?: number; text?: string }>;
	onProgress: (cb: (p: { received: number; total: number }) => void) => () => void;
};

/** True inside the Android app. Server renders and the plain browser are false,
 *  so hydration never mismatches. */
export function useAndroidShell(): boolean {
	return useSyncExternalStore(noSubscribe, () => navigator.userAgent.includes(ANDROID_SHELL_UA), () => false);
}

/** The Android app's own version (its user-agent token), e.g. "0.7.0-android.1". */
export function androidShellVersion(userAgent: string): string | null {
	const match = new RegExp(`${ANDROID_SHELL_UA}/(\\S+)`).exec(userAgent);
	const version = match?.[1];
	return version && version !== "dev" ? version : null;
}

export function useAndroidShellVersion(): string | null {
	return useSyncExternalStore(noSubscribe, () => androidShellVersion(navigator.userAgent), () => null);
}

/** One line for `claude auth status` (JSON by default) as the phone shows it. */
export function claudeCodeAccountText(result: { installed: boolean; code?: number; text?: string }): string | null {
	if (!result.installed) return null;
	const text = result.text?.trim() ?? "";
	let status: Record<string, unknown> | null = null;
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && "loggedIn" in parsed) status = parsed as Record<string, unknown>;
	} catch { /* plain text */ }
	if (!status) return text || (result.code === 0 ? "Signed in." : "Not signed in.");
	if (status.loggedIn !== true) return "Not signed in. Tap Sign in to connect your Claude account.";
	const str = (key: string) => (typeof status[key] === "string" && status[key] ? status[key] as string : null);
	if (status.authMethod === "api_key" && !str("email")) return "Signed in with an API key.";
	const plan = str("subscriptionType");
	return [str("email") ? `Signed in as ${str("email")}` : "Signed in", str("orgName"), plan && `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan`]
		.filter(Boolean).join(" · ") + ".";
}

/** Phone-width layout (the sidebar's drawer breakpoint, Tailwind's `max-md`).
 *  False on the server and in wide windows, so desktop rendering never changes. */
export const PHONE_LAYOUT_QUERY = "(max-width: 767px)";

/** matchMedia, false where it doesn't exist (tests, old engines). */
export function mediaMatches(query: string): boolean {
	return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
}

function subscribePhoneLayout(onChange: () => void): () => void {
	if (typeof window.matchMedia !== "function") return () => {};
	const query = window.matchMedia(PHONE_LAYOUT_QUERY);
	query.addEventListener("change", onChange);
	return () => query.removeEventListener("change", onChange);
}

export function usePhoneLayout(): boolean {
	return useSyncExternalStore(subscribePhoneLayout, () => mediaMatches(PHONE_LAYOUT_QUERY), () => false);
}
