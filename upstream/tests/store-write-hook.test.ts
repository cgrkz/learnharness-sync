/**
 * The store-write hook (this fork's sync): every successful store write, and
 * every graph ledger append, tells listeners the path, so sync can upload
 * settings, themes, prompts and graph changes right away.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { notifyStoreWrite, onStoreWrite, writeFileAtomicSync } from "../src/store/atomic-write.ts";

test("listeners hear each successful write, and stop hearing once unsubscribed", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-write-hook-"));
	const heard: string[] = [];
	const off = onStoreWrite((file) => heard.push(file));
	try {
		const file = path.join(dir, "settings.json");
		writeFileAtomicSync(file, "{}");
		notifyStoreWrite(path.join(dir, "graph", "nodes.jsonl"));
		assert.deepEqual(heard, [file, path.join(dir, "graph", "nodes.jsonl")]);
		// A failed write is not announced.
		assert.throws(() => writeFileAtomicSync(path.join(dir, "missing", "x.json"), "{}"));
		assert.equal(heard.length, 2);
	} finally {
		off();
		fs.rmSync(dir, { recursive: true, force: true });
	}
	writeFileAtomicSync(path.join(os.tmpdir(), `lh-write-hook-${process.pid}.json`), "{}");
	fs.rmSync(path.join(os.tmpdir(), `lh-write-hook-${process.pid}.json`), { force: true });
	assert.equal(heard.length, 2);
});

test("a throwing listener doesn't break the write or the other listeners", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-write-hook-"));
	const heard: string[] = [];
	const offBad = onStoreWrite(() => { throw new Error("listener bug"); });
	const offGood = onStoreWrite((file) => heard.push(file));
	const warn = console.warn;
	console.warn = () => {};
	try {
		writeFileAtomicSync(path.join(dir, "a.json"), "{}");
		assert.equal(fs.readFileSync(path.join(dir, "a.json"), "utf8"), "{}");
		assert.equal(heard.length, 1);
	} finally {
		console.warn = warn;
		offBad();
		offGood();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
