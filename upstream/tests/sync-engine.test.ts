/**
 * Two devices (a "Mac" and a "Phone", each with its own data directory)
 * syncing through an in-process copy of the relay (sync/relay).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Vault } from "../../sync/relay/src/core.ts";
import { handle } from "../../sync/relay/src/http.ts";
import { memorySql } from "../../sync/relay/test/sqlite.ts";
import { createKeyring, unlockKeyring } from "../src/sync/crypto.ts";
import { SyncEngine } from "../src/sync/engine.ts";
import { LocalData } from "../src/sync/local.ts";
import { Attachments, WaitingForWifiError } from "../src/sync/attachments.ts";
import { RelayClient, registerDevice } from "../src/sync/relay-client.ts";

const DEV = "dev-secret-0123456789abcdef";
const PASS = "correct horse battery";

function relayFetch() {
	const vault = new Vault(memorySql());
	const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) =>
		handle(new Request(input instanceof URL ? input.href : String(input), init), { vault, env: { DEV_AUTH_SECRET: DEV }, notify: () => {} })) as typeof fetch;
	return { vault, fetcher };
}

function writeChat(root: string, id: string, title: string, messages: unknown[] = []) {
	fs.mkdirSync(path.join(root, "chats"), { recursive: true });
	fs.writeFileSync(path.join(root, "chats", `${id}.json`), JSON.stringify({ id, title, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", messages }, null, "\t"));
}
const readChat = (root: string, id: string) => {
	try {
		return JSON.parse(fs.readFileSync(path.join(root, "chats", `${id}.json`), "utf-8"));
	} catch {
		return null;
	}
};
const chatTitles = (root: string) => fs.readdirSync(path.join(root, "chats")).filter((f) => f.endsWith(".json")).map((f) => readChat(root, f.slice(0, -5)).title).sort();

async function device(name: string, fetcher: typeof fetch, opts: { createKeyring?: boolean; busy?: Set<string>; metered?: boolean } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `lh-sync-${name}-`));
	const reg = await registerDevice("http://relay", { devSecret: DEV }, { name, platform: "test" }, fetcher);
	const relay = new RelayClient("http://relay", reg.token, fetcher);
	let keys;
	const existing = await relay.keyring();
	if (!existing) {
		const made = await createKeyring(PASS);
		assert.ok(await relay.putKeyring(made.keyring, 0));
		keys = made.keys;
	} else {
		keys = await unlockKeyring(existing.data, PASS);
	}
	const applied: { chats: string[]; graph: boolean; settings: boolean }[] = [];
	const busy = opts.busy ?? new Set<string>();
	const local = new LocalData(root);
	const attachments = new Attachments({ local, relay, keys, cacheDir: path.join(root, "sync", "files"), home: root, holdBigDownloads: () => opts.metered === true, bigFileBytes: 1000 });
	const engine = new SyncEngine({
		attachments, local, relay, keys, deviceId: reg.device.id, deviceName: name,
		stateFile: path.join(root, "sync", "state.json"), isBusy: (id) => busy.has(id),
		onApplied: (c) => applied.push(c),
	});
	return { root, engine, applied, busy, relay, attachments };
}

test("two devices merge their lessons, graph and shared settings on first sync, keeping per-device settings", async () => {
	const { fetcher } = relayFetch();
	const mac = await device("MacBook", fetcher);
	const phone = await device("Phone", fetcher);
	writeChat(mac.root, "chat_a", "Binary search");
	writeChat(phone.root, "chat_b", "Interpolation search");
	fs.mkdirSync(path.join(mac.root, "graph"), { recursive: true });
	fs.writeFileSync(path.join(mac.root, "graph", "nodes.jsonl"), `{"id":"n_1","name":"Invariant"}\n`);
	fs.writeFileSync(path.join(mac.root, "settings.json"), JSON.stringify({ version: 1, appearance: { theme: "rose-pine" }, models: { strong: { model: { provider: "claude-code", id: "opus" } } } }));
	fs.writeFileSync(path.join(phone.root, "settings.json"), JSON.stringify({ version: 1, models: { strong: { model: { provider: "opencode-go", id: "deepseek-v4.1-flash" } } } }));

	await mac.engine.sync();
	await phone.engine.sync();
	await mac.engine.sync();

	assert.deepEqual(chatTitles(mac.root), ["Binary search", "Interpolation search"]);
	assert.deepEqual(chatTitles(phone.root), ["Binary search", "Interpolation search"]);
	assert.equal(fs.readFileSync(path.join(phone.root, "graph", "nodes.jsonl"), "utf-8"), `{"id":"n_1","name":"Invariant"}\n`);
	const phoneSettings = JSON.parse(fs.readFileSync(path.join(phone.root, "settings.json"), "utf-8"));
	assert.equal(phoneSettings.appearance.theme, "rose-pine", "appearance follows you");
	assert.equal(phoneSettings.models.strong.model.id, "deepseek-v4.1-flash", "model choices stay per device");
	assert.equal(mac.engine.status.phase, "idle");
});

test("an edit on one device reaches the other; nothing is re-sent when nothing changed", async () => {
	const { fetcher, vault } = relayFetch();
	const mac = await device("MacBook", fetcher);
	const phone = await device("Phone", fetcher);
	writeChat(mac.root, "chat_a", "Binary search", [{ role: "user", text: "teach me" }]);
	await mac.engine.sync();
	await phone.engine.sync();
	writeChat(phone.root, "chat_a", "Binary search", [{ role: "user", text: "teach me" }, { role: "assistant", text: "Let's start." }]);
	await phone.engine.sync();
	await mac.engine.sync();
	assert.equal(readChat(mac.root, "chat_a").messages.length, 2);
	const seq = vault.currentSeq();
	await mac.engine.sync();
	await phone.engine.sync();
	assert.equal(vault.currentSeq(), seq, "a quiet sync writes nothing");
});

test("a lesson changed on both devices before syncing is kept twice; nothing is lost", async () => {
	const { fetcher } = relayFetch();
	const mac = await device("MacBook", fetcher);
	const phone = await device("Phone", fetcher);
	writeChat(mac.root, "chat_a", "Binary search", [1]);
	await mac.engine.sync();
	await phone.engine.sync();
	writeChat(mac.root, "chat_a", "Binary search", [1, "mac reply"]);
	writeChat(phone.root, "chat_a", "Binary search", [1, "phone reply"]);
	await mac.engine.sync();
	await phone.engine.sync(); // conflict here: the phone's version becomes a copy
	await mac.engine.sync();
	for (const root of [mac.root, phone.root]) {
		assert.deepEqual(chatTitles(root), ["Binary search", "Binary search (from Phone)"]);
		assert.deepEqual(readChat(root, "chat_a").messages, [1, "mac reply"]);
	}
	const copyFile = fs.readdirSync(path.join(mac.root, "chats")).find((f) => f !== "chat_a.json")!;
	assert.deepEqual(readChat(mac.root, copyFile.slice(0, -5)).messages, [1, "phone reply"]);
});

test("deleting a lesson syncs, and it can be restored from the trash on either device", async () => {
	const { fetcher } = relayFetch();
	const mac = await device("MacBook", fetcher);
	const phone = await device("Phone", fetcher);
	writeChat(mac.root, "chat_a", "Binary search");
	writeChat(mac.root, "chat_keep", "Keep me");
	await mac.engine.sync();
	await phone.engine.sync();
	fs.unlinkSync(path.join(mac.root, "chats", "chat_a.json"));
	await mac.engine.sync();
	await phone.engine.sync();
	assert.equal(readChat(phone.root, "chat_a"), null);
	const trash = phone.engine.trash();
	assert.deepEqual(trash.map((t) => t.title), ["Binary search"]);
	assert.ok(await phone.engine.restore(trash[0]!.rid));
	assert.equal(readChat(phone.root, "chat_a").title, "Binary search");
	await mac.engine.sync();
	assert.equal(readChat(mac.root, "chat_a").title, "Binary search");
	assert.deepEqual(mac.engine.trash(), []);
});

test("a lesson with a reply running is left alone until the reply settles, and others see it as busy", async () => {
	const { fetcher } = relayFetch();
	const mac = await device("MacBook", fetcher);
	const phone = await device("Phone", fetcher);
	writeChat(mac.root, "chat_a", "Binary search", [1]);
	await mac.engine.sync();
	await phone.engine.sync();
	phone.busy.add("chat_a");
	await phone.engine.sync(); // takes the lease
	await mac.engine.sync();
	assert.deepEqual(Object.keys(mac.engine.status.busyElsewhere), ["chat_a"], "the Mac sees the reply running on the phone");
	writeChat(mac.root, "chat_a", "Binary search", [1, "edited on mac"]);
	await mac.engine.sync();
	await phone.engine.sync();
	assert.deepEqual(readChat(phone.root, "chat_a").messages, [1], "not overwritten mid-reply");
	phone.busy.delete("chat_a");
	await phone.engine.sync();
	assert.deepEqual(readChat(phone.root, "chat_a").messages, [1, "edited on mac"], "applied once the reply settled");
	await mac.engine.sync();
	assert.deepEqual(mac.engine.status.busyElsewhere, {}, "the lease is released");
});

test("graph lines merge as a set across devices, and a removed line is removed everywhere", async () => {
	const { fetcher } = relayFetch();
	const mac = await device("MacBook", fetcher);
	const phone = await device("Phone", fetcher);
	for (const [root, line] of [[mac.root, `{"id":"n_mac"}`], [phone.root, `{"id":"n_phone"}`]] as const) {
		fs.mkdirSync(path.join(root, "graph"), { recursive: true });
		fs.writeFileSync(path.join(root, "graph", "nodes.jsonl"), `{"id":"n_shared"}\n${line}\n`);
	}
	await mac.engine.sync();
	await phone.engine.sync();
	await mac.engine.sync();
	const lines = (root: string) => fs.readFileSync(path.join(root, "graph", "nodes.jsonl"), "utf-8").trim().split("\n").sort();
	assert.deepEqual(lines(mac.root), [`{"id":"n_mac"}`, `{"id":"n_phone"}`, `{"id":"n_shared"}`]);
	assert.deepEqual(lines(phone.root), lines(mac.root));
	fs.writeFileSync(path.join(mac.root, "graph", "nodes.jsonl"), `{"id":"n_shared"}\n{"id":"n_phone"}\n`);
	await mac.engine.sync();
	await phone.engine.sync();
	assert.deepEqual(lines(phone.root), [`{"id":"n_phone"}`, `{"id":"n_shared"}`]);
	assert.ok(phone.applied.some((c) => c.graph), "the graph view is told to refresh");
});

test("the relay never sees titles or lesson text", async () => {
	const { fetcher, vault } = relayFetch();
	const mac = await device("MacBook", fetcher);
	writeChat(mac.root, "chat_secret", "My private research topic", [{ text: "confidential notes" }]);
	await mac.engine.sync();
	const everything = JSON.stringify(vault.changes(0, 1000, 1e9).records);
	assert.ok(!everything.includes("private research"));
	assert.ok(!everything.includes("chat_secret"), "not even the lesson's id");
	assert.ok(!Buffer.from(everything).toString("base64").includes(Buffer.from("confidential").toString("base64")));
});

test("files the tutor opened on one device can be read on the other; big ones can wait for Wi-Fi", async () => {
	const { fetcher, vault } = relayFetch();
	const mac = await device("MacBook", fetcher);
	const phone = await device("Phone", fetcher, { metered: true });
	const notes = path.join(mac.root, "Projects", "notes.md");
	fs.mkdirSync(path.dirname(notes), { recursive: true });
	fs.writeFileSync(notes, "# Binary search\nThe invariant: lo <= answer <= hi.\n");
	const big = path.join(mac.root, "Projects", "big.txt");
	fs.writeFileSync(big, "x".repeat(5000));
	const call = (name: string, p: string) => ({ type: "toolCall", id: `call_${name}_${p.length}`, name, arguments: { path: p } });
	writeChat(mac.root, "chat_a", "Binary search", [{ role: "assistant", content: [call("read", notes), call("pdf", big), call("ls", path.dirname(notes))] }]);
	await mac.engine.sync();
	await phone.engine.sync();

	// Both "devices" share this disk: hide the Mac's originals from the phone.
	const away = path.join(mac.root, "Projects-away");
	fs.renameSync(path.dirname(notes), away);
	const copy = await phone.attachments.localPathFor(notes);
	assert.notEqual(copy, notes);
	assert.equal(fs.readFileSync(copy, "utf-8"), "# Binary search\nThe invariant: lo <= answer <= hi.\n");
	assert.equal(await phone.attachments.localPathFor(copy), copy, "a local path stays as it is");
	await assert.rejects(phone.attachments.localPathFor(big), WaitingForWifiError, "a big file waits on a metered network");
	fs.renameSync(away, path.dirname(notes));
	assert.equal(await mac.attachments.localPathFor(notes), notes, "the original device reads its own file");

	const stored = JSON.stringify(vault.changes(0, 1000, 1e9).records);
	assert.ok(!stored.includes("invariant") && !stored.includes("notes.md"), "neither the file nor its path is readable on the relay");
	const before = vault.currentSeq();
	await mac.engine.sync();
	assert.equal(vault.currentSeq(), before, "an unchanged file isn't uploaded again");
});

test("a file the tutor named with ~ or a relative path on one device is found on the other, whose home differs", async () => {
	const { fetcher } = relayFetch();
	const mac = await device("MacBook", fetcher);
	const phone = await device("Phone", fetcher);
	// Each device's home is its own root, so "~/" means different folders.
	fs.mkdirSync(path.join(mac.root, "notes"), { recursive: true });
	fs.writeFileSync(path.join(mac.root, "notes", "heap.md"), "A heap keeps the smallest key on top.\n");
	writeChat(mac.root, "chat_h", "Heaps", [{ role: "assistant", content: [{ type: "toolCall", id: "call_r", name: "read", arguments: { path: "~/notes/heap.md" } }] }]);
	await mac.engine.sync();
	await phone.engine.sync();
	const copy = await phone.attachments.localPathFor("~/notes/heap.md");
	assert.notEqual(copy, "~/notes/heap.md");
	assert.equal(fs.readFileSync(copy, "utf-8"), "A heap keeps the smallest key on top.\n");
	assert.equal(await phone.attachments.localPathFor("~/notes/other.md"), "~/notes/other.md", "an unknown path stays as it is");
});
