/**
 * Per-build sync settings for this fork's Mac app (sync/DESIGN.md): the relay
 * URL, the Google Desktop OAuth client, and where this build's releases live.
 * Generated into electron/sync-config.json by scripts/make-sync-config.mjs
 * (never committed); absent = a build without sync, like the official app.
 */
const fs = require("node:fs");
const path = require("node:path");

function readSyncConfig() {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "sync-config.json"), "utf8"));
		return raw && typeof raw === "object" ? raw : {};
	} catch {
		return {};
	}
}

/** The environment the LearnHarness server reads (src/sync/service.ts). */
function syncServerEnv(config = readSyncConfig()) {
	const env = {};
	if (typeof config.relayUrl === "string") env.LH_SYNC_RELAY_URL = config.relayUrl;
	if (typeof config.googleClientId === "string") env.LH_SYNC_GOOGLE_CLIENT_ID = config.googleClientId;
	if (typeof config.googleClientSecret === "string") env.LH_SYNC_GOOGLE_CLIENT_SECRET = config.googleClientSecret;
	return env;
}

module.exports = { readSyncConfig, syncServerEnv };
