/**
 * Claude Code on Android (src/agent/claude-code/binary.ts): the shell's
 * downloaded CLI runs through the APK's musl loader, and its network goes
 * through the shell's loopback proxy. Desktop behaviour is unchanged.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { claudeCommand, claudeProcessEnv } from "../src/agent/claude-code/binary.ts";
import { androidShellVersion, claudeCodeAccountText } from "../lib/android-shell.ts";

test("desktop: the binary is started directly", () => {
	assert.deepEqual(claudeCommand("/usr/local/bin/claude", ["--version"], {}), ["/usr/local/bin/claude", ["--version"]]);
	assert.deepEqual(claudeCommand("/x/claude", ["-p"], { LH_ANDROID_ELF_LOADER: "/lib/ld.so" }), ["/x/claude", ["-p"]], "loader only applies on Android");
});

test("android: the loader starts the binary", () => {
	const env = { LH_ANDROID: "1", LH_ANDROID_ELF_LOADER: "/app/lib/libldmusl.so" };
	assert.deepEqual(claudeCommand("/data/home/claude", ["-p", "--verbose"], env), ["/app/lib/libldmusl.so", ["/data/home/claude", "-p", "--verbose"]]);
});

test("android: proxy and update settings for the CLI, shell secrets removed", () => {
	const saved = { ...process.env };
	try {
		process.env.LH_ANDROID = "1";
		process.env.LH_ANDROID_CLAUDE_PROXY = "http://lh:secret@127.0.0.1:4000";
		const input: Record<string, string | undefined> = { HOME: "/h", LH_ANDROID_RENDER_SECRET: "s", LH_ANDROID_CLAUDE_PROXY: "p", LD_LIBRARY_PATH: "/lib" };
		const env = claudeProcessEnv(input);
		assert.equal(env.HTTPS_PROXY, "http://lh:secret@127.0.0.1:4000");
		assert.equal(env.NO_PROXY, "127.0.0.1,localhost", "the MCP tool bridge on loopback bypasses the proxy");
		assert.equal(env.DISABLE_AUTOUPDATER, "1");
		assert.equal(env.HOME, "/h");
		for (const gone of ["LH_ANDROID_RENDER_SECRET", "LH_ANDROID_CLAUDE_PROXY", "LD_LIBRARY_PATH"]) assert.equal(env[gone], undefined, gone);
		delete process.env.LH_ANDROID;
		const desktop: Record<string, string | undefined> = { HOME: "/h" };
		assert.deepEqual(claudeProcessEnv(desktop), { HOME: "/h" }, "desktop env passes through untouched");
	} finally {
		process.env = saved;
	}
});

test("android: auth status reads as one line", () => {
	assert.equal(claudeCodeAccountText({ installed: false }), null);
	assert.equal(claudeCodeAccountText({ installed: true, code: 1, text: JSON.stringify({ loggedIn: false, authMethod: "none" }, null, 2) }),
		"Not signed in. Tap Sign in to connect your Claude account.");
	assert.equal(claudeCodeAccountText({ installed: true, code: 0, text: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "a@b.c", orgName: "Org", subscriptionType: "max" }) }),
		"Signed in as a@b.c · Org · Max plan.");
	assert.equal(claudeCodeAccountText({ installed: true, code: 0, text: JSON.stringify({ loggedIn: true, authMethod: "api_key" }) }), "Signed in with an API key.");
	assert.equal(claudeCodeAccountText({ installed: true, code: 1, text: "Not logged in." }), "Not logged in.");
	assert.equal(claudeCodeAccountText({ installed: true, code: 0, text: "" }), "Signed in.");
});

test("android: the app version comes from the shell's user agent", () => {
	assert.equal(androidShellVersion("Mozilla/5.0 (Linux; Android 17) Chrome/140 Mobile LearnHarnessAndroid/0.7.0-android.2"), "0.7.0-android.2");
	assert.equal(androidShellVersion("Mozilla/5.0 LearnHarnessAndroid/dev"), null);
	assert.equal(androidShellVersion("Mozilla/5.0 (Macintosh)"), null);
});
