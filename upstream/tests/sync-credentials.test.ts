import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isSensitivePath } from "../src/agent/tools/fs-shared.ts";
import { credentialsFile } from "../src/sync/credentials.ts";

test("the tutor's file tools can't open this device's sync token and data key", () => {
	const home = os.tmpdir();
	const authFile = path.join(home, "lh-app", "auth.json");
	const sync = credentialsFile(authFile);
	assert.equal(path.dirname(sync), path.dirname(authFile), "kept beside the API keys, not in the data directory");
	assert.equal(isSensitivePath(sync, home, authFile), true);
	assert.equal(isSensitivePath(`${sync}.tmp-0f0e0d0c-0b0a-4908-8706-050403020100`, home, authFile), true, "its atomic-write temp too");
	assert.equal(isSensitivePath(path.join(home, "lh-app", "notes.md"), home, authFile), false);
});

test("sidebar indicator: background sync cycles read as synced, only the first sync spins", async () => {
	const { syncIndicatorState } = await import("../components/sync-indicator.tsx");
	const base = { signedIn: true, unlocked: true };
	assert.equal(syncIndicatorState({ ...base, status: { phase: "syncing", lastSyncAt: null } })?.kind, "syncing");
	assert.equal(syncIndicatorState({ ...base, status: { phase: "syncing", lastSyncAt: Date.now() } })?.kind, "synced");
	assert.equal(syncIndicatorState({ ...base, status: { phase: "offline", lastSyncAt: Date.now() } })?.kind, "offline");
	assert.equal(syncIndicatorState({ signedIn: true, unlocked: false, status: null })?.kind, "locked");
	assert.equal(syncIndicatorState({ signedIn: false, unlocked: false, status: null }), null);
});

test("delete dialogs: with sync on, the wording points at Recently deleted instead of 'cannot be undone'", async () => {
	const { SESSION_DELETE_COPY, withSyncTrash } = await import("../components/delete-session-dialog.tsx");
	assert.match(withSyncTrash(SESSION_DELETE_COPY.body, false), /This cannot be undone\.$/);
	const synced = withSyncTrash(SESSION_DELETE_COPY.body, true);
	assert.doesNotMatch(synced, /cannot be undone|permanently/);
	assert.match(synced, /^This removes the session/);
	assert.match(synced, /Recently deleted can restore it for 30 days\.$/);
});
