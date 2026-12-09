/**
 * This fork's builds (0.7.0-sync.N) run behind the official releases: an
 * announcement of a newer official release would describe features the
 * build doesn't have, so it is skipped; others still show.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { selectMessage } = require("../electron/startup-messages.cjs") as { selectMessage: (feed: unknown, dismissed: Set<string>, appVersion?: string) => { id: string } | null };
const entry = (id: string, publishedAt: string) => ({ id, title: id, publishedAt, bodyMarkdown: "notes" });
const feed = { schemaVersion: 1, messages: [entry("release-v0.7.0", "2026-11-21T05:31:12Z"), entry("release-v0.8.0", "2026-12-05T11:15:26Z")] };

test("a fork build skips announcements of official releases newer than its base", () => {
	assert.equal(selectMessage(feed, new Set(), "0.7.0-sync.3")?.id, "release-v0.7.0");
	assert.equal(selectMessage(feed, new Set(), "0.8.0")?.id, "release-v0.8.0");
	assert.equal(selectMessage(feed, new Set(), undefined)?.id, "release-v0.8.0", "without a version: unchanged upstream behaviour");
	const notice = { schemaVersion: 1, messages: [...feed.messages, entry("maintenance-2026-12", "2026-12-06T00:00:00Z")] };
	assert.equal(selectMessage(notice, new Set(), "0.7.0-sync.3")?.id, "maintenance-2026-12", "other announcements still show");
	assert.equal(selectMessage(feed, new Set(["release-v0.7.0"]), "0.7.0-sync.3"), null);
});
