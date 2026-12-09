/**
 * File tools and files synced from the other device (this fork's sync): a
 * synced copy opens as is (it lives in sync's download folder, outside any
 * File access folders here); this device's own paths keep every check.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { openableFilePath, setRemoteFileResolver } from "../src/agent/tools/remote-files.ts";

test("own paths go through the checks; a synced copy skips the folder limits", async () => {
	const checked: string[] = [];
	const check = (p: string) => { checked.push(p); if (p.includes("secret")) throw new Error("Access denied"); return `/checked${p}`; };
	try {
		setRemoteFileResolver(async (raw) => (raw === "/mac/notes.md" ? "/data/sync/files/abc/notes.md" : raw));
		assert.equal(await openableFilePath("/mac/notes.md", check), "/data/sync/files/abc/notes.md");
		assert.equal(await openableFilePath("/phone/own.md", check), "/checked/phone/own.md");
		await assert.rejects(openableFilePath("/phone/secret.md", check), /Access denied/);
		assert.deepEqual(checked, ["/phone/own.md", "/phone/secret.md"]);
		setRemoteFileResolver(null);
		assert.equal(await openableFilePath("/mac/notes.md", check), "/checked/mac/notes.md", "with sync off every path is checked");
	} finally {
		setRemoteFileResolver(null);
	}
});
