import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import { test } from "node:test";
import { CHUNK_CHARS, TRASH_KEEP_MS, Vault } from "../src/core.ts";
import { handle, type RelayDeps } from "../src/http.ts";
import { memorySql } from "./sqlite.ts";

const DEV = "dev-secret-0123456789abcdef";

function relay(now = () => Date.now()) {
	const vault = new Vault(memorySql(), now);
	const notified: number[] = [];
	const pings: { seq: number; by?: string }[] = [];
	const deps: RelayDeps = { vault, env: { DEV_AUTH_SECRET: DEV }, notify: (seq, by) => { notified.push(seq); pings.push({ seq, by }); } };
	const call = async (method: string, path: string, body?: unknown, token?: string) => {
		const res = await handle(new Request(`http://relay${path}`, {
			method,
			headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		}), deps);
		return { status: res.status, body: (await res.json()) as Record<string, any> };
	};
	const signIn = async (name: string) => (await call("POST", "/v1/auth/dev", { secret: DEV, device: { name, platform: "test" } })).body.token as string;
	return { vault, deps, call, signIn, notified, pings };
}

test("devices sign in, and unauthenticated calls are refused", async () => {
	const r = relay();
	assert.equal((await r.call("GET", "/v1/me")).status, 401);
	assert.equal((await r.call("POST", "/v1/auth/dev", { secret: "wrong-secret-0123456789", device: {} })).status, 401);
	const mac = await r.signIn("MacBook");
	const me = await r.call("GET", "/v1/me", undefined, mac);
	assert.equal(me.status, 200);
	assert.equal(me.body.device.name, "MacBook");
	const phone = await r.signIn("Pixel");
	const devices = await r.call("GET", "/v1/devices", undefined, phone);
	assert.deepEqual(devices.body.devices.map((d: any) => d.name), ["MacBook", "Pixel"]);
	// Removing the Mac revokes its token.
	const macId = devices.body.devices[0].id;
	assert.equal((await r.call("DELETE", `/v1/devices/${macId}`, undefined, phone)).status, 200);
	assert.equal((await r.call("GET", "/v1/me", undefined, mac)).status, 401);
});

test("dev sign-in does not exist unless a long secret is configured", async () => {
	const vault = new Vault(memorySql());
	const res = await handle(new Request("http://relay/v1/auth/dev", { method: "POST", body: JSON.stringify({ secret: "" }) }),
		{ vault, env: {}, notify: () => {} });
	assert.equal(res.status, 404);
});

test("keyring is compare-and-swap: create once, then replace by version", async () => {
	const r = relay();
	const t = await r.signIn("Mac");
	assert.equal((await r.call("GET", "/v1/keyring", undefined, t)).body.keyring, null);
	assert.equal((await r.call("PUT", "/v1/keyring", { data: "wrapped-1", expectedVersion: 0 }, t)).status, 200);
	const second = await r.call("PUT", "/v1/keyring", { data: "wrapped-x", expectedVersion: 0 }, t);
	assert.equal(second.status, 409);
	assert.equal(second.body.current.data, "wrapped-1");
	assert.equal((await r.call("PUT", "/v1/keyring", { data: "wrapped-2", expectedVersion: 1 }, t)).body.keyring.version, 2);
});

test("records: compare-and-swap writes, a change feed by sequence, conflicts return the current copy", async () => {
	const r = relay();
	const mac = await r.signIn("Mac");
	const phone = await r.signIn("Phone");
	const w1 = await r.call("POST", "/v1/records", { writes: [{ id: "recAAAAAAAA", baseRev: 0, payload: "cipher-1" }, { id: "recBBBBBBBB", baseRev: 0, payload: "cipher-b" }] }, mac);
	assert.deepEqual(w1.body.results.map((x: any) => [x.ok, x.rev, x.seq]), [[true, 1, 1], [true, 1, 2]]);
	assert.deepEqual(r.notified, [2]);

	// The phone updates A from rev 1; the Mac, also from rev 1, loses.
	assert.equal((await r.call("POST", "/v1/records", { writes: [{ id: "recAAAAAAAA", baseRev: 1, payload: "cipher-phone" }] }, phone)).body.results[0].ok, true);
	const lost = await r.call("POST", "/v1/records", { writes: [{ id: "recAAAAAAAA", baseRev: 1, payload: "cipher-mac" }] }, mac);
	assert.equal(lost.body.results[0].ok, false);
	assert.equal(lost.body.results[0].current.payload, "cipher-phone");
	assert.equal(lost.body.results[0].current.rev, 2);

	const feed = await r.call("GET", "/v1/changes?since=0", undefined, mac);
	assert.deepEqual(feed.body.records.map((x: any) => [x.id, x.rev, x.seq]), [["recBBBBBBBB", 1, 2], ["recAAAAAAAA", 2, 3]]);
	assert.equal(feed.body.cursor, 3);
	assert.equal(feed.body.more, false);
	assert.equal((await r.call("GET", "/v1/changes?since=3", undefined, mac)).body.records.length, 0);
});

test("records reject bad input", async () => {
	const r = relay();
	const t = await r.signIn("Mac");
	for (const writes of [[], [{ id: "../etc", baseRev: 0, payload: "x" }], [{ id: "recAAAAAAAA", baseRev: -1, payload: "x" }], [{ id: "recAAAAAAAA", baseRev: 0, payload: null }]]) {
		assert.equal((await r.call("POST", "/v1/records", { writes }, t)).status, 400, JSON.stringify(writes));
	}
});

test("large payloads are chunked and come back whole; the feed pages by size", async () => {
	const r = relay();
	const t = await r.signIn("Mac");
	const big = "x".repeat(CHUNK_CHARS * 2 + 123);
	await r.call("POST", "/v1/records", { writes: [{ id: "recBIGBIGBIG", baseRev: 0, payload: big }] }, t);
	assert.equal(r.vault.getRecord("recBIGBIGBIG")!.payload, big);
	for (let i = 0; i < 5; i++) await r.call("POST", "/v1/records", { writes: [{ id: `recSMALL000${i}`, baseRev: 0, payload: "s" }] }, t);
	const page = r.vault.changes(0, 200, CHUNK_CHARS); // the big one alone fills the page
	assert.equal(page.records.length, 1);
	assert.equal(page.more, true);
	const rest = r.vault.changes(page.cursor, 200, CHUNK_CHARS);
	assert.equal(rest.records.length, 5);
});

test("trash: a deletion keeps its encrypted copy for 30 days, then the copy is cleared", async () => {
	let now = 1_000_000;
	const r = relay(() => now);
	const t = await r.signIn("Mac");
	await r.call("POST", "/v1/records", { writes: [{ id: "recLESSON01", baseRev: 0, payload: "lesson" }] }, t);
	await r.call("POST", "/v1/records", { writes: [{ id: "recLESSON01", baseRev: 1, deleted: true, payload: null }] }, t);
	const trashed = await r.call("GET", "/v1/records/recLESSON01", undefined, t);
	assert.equal(trashed.body.record.deleted, true);
	assert.equal(trashed.body.record.payload, "lesson", "a delete keeps the last copy for the trash");
	now += TRASH_KEEP_MS - 1;
	assert.equal(r.vault.purgeTrash(), 0);
	now += 2;
	assert.equal(r.vault.purgeTrash(), 1);
	const gone = r.vault.getRecord("recLESSON01")!;
	assert.equal(gone.deleted, true);
	assert.equal(gone.payload, null);
});

test("leases: one device holds a running reply; others see it; it expires", async () => {
	let now = 5_000_000;
	const r = relay(() => now);
	const mac = await r.signIn("Mac");
	const phone = await r.signIn("Phone");
	assert.equal((await r.call("PUT", "/v1/leases/recLESSON01", { ttlMs: 120_000 }, mac)).status, 200);
	assert.equal((await r.call("PUT", "/v1/leases/recLESSON01", { ttlMs: 120_000 }, phone)).status, 409);
	const feed = await r.call("GET", "/v1/changes?since=0", undefined, phone);
	assert.equal(feed.body.leases.length, 1);
	now += 120_001;
	assert.equal((await r.call("GET", "/v1/changes?since=0", undefined, phone)).body.leases.length, 0);
	assert.equal((await r.call("PUT", "/v1/leases/recLESSON01", { ttlMs: 120_000 }, phone)).status, 200);
});

test("Google sign-in: only the owner's verified account, for one of the app's client IDs", async () => {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" } as JsonWebKey & { kid: string };
	const sign = (claims: Record<string, unknown>, kid = "k1") => {
		const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
		const head = `${enc({ alg: "RS256", kid, typ: "JWT" })}.${enc(claims)}`;
		const sig = createSign("RSA-SHA256").update(head).sign(privateKey).toString("base64url");
		return `${head}.${sig}`;
	};
	const nowS = Math.floor(Date.now() / 1000);
	const good = { iss: "https://accounts.google.com", aud: "web-client", sub: "123", email: "Me@Example.com", email_verified: true, iat: nowS, exp: nowS + 3600 };
	const vault = new Vault(memorySql());
	const deps: RelayDeps = { vault, env: { OWNER_EMAIL: "me@example.com", GOOGLE_CLIENT_IDS: "web-client, desktop-client" }, notify: () => {}, googleKeys: async () => ({ keys: [jwk] }) };
	const signIn = async (idToken: string) => {
		const res = await handle(new Request("http://relay/v1/auth/google", { method: "POST", body: JSON.stringify({ idToken, device: { name: "Pixel", platform: "android" } }) }), deps);
		return { status: res.status, body: (await res.json()) as Record<string, any> };
	};
	const ok = await signIn(sign(good));
	assert.equal(ok.status, 200);
	assert.equal(ok.body.email, "me@example.com");
	assert.ok(vault.authenticate(ok.body.token));
	for (const [label, token] of [
		["someone else", sign({ ...good, email: "other@example.com" })],
		["unverified email", sign({ ...good, email_verified: false })],
		["another app", sign({ ...good, aud: "not-mine" })],
		["expired", sign({ ...good, exp: nowS - 3600 })],
		["wrong issuer", sign({ ...good, iss: "https://evil.example" })],
		["unknown key", sign(good, "k2")],
		["tampered", sign(good).replace(/\.[^.]+\./, `.${Buffer.from(JSON.stringify({ ...good, email: "x@y.z" })).toString("base64url")}.`)],
	] as const) {
		assert.equal((await signIn(token)).status, 401, label);
	}
});

test("blobs: stored once by content ID, fetched whole, and only by signed-in devices", async () => {
	const r = relay();
	const t = await r.signIn("Mac");
	const id = "blobAAAAAAAAAAAAAAAA";
	const big = "Q".repeat(CHUNK_CHARS + 77);
	const put = async (token?: string) => handle(new Request(`http://relay/v1/blobs/${id}`, { method: "PUT", headers: token ? { authorization: `Bearer ${token}` } : {}, body: big }), r.deps);
	assert.equal((await put()).status, 401);
	assert.deepEqual(await (await put(t)).json(), { stored: true });
	assert.deepEqual(await (await put(t)).json(), { stored: false }, "same content, same id: no second copy");
	const head = await handle(new Request(`http://relay/v1/blobs/${id}`, { method: "HEAD", headers: { authorization: `Bearer ${t}` } }), r.deps);
	assert.equal(head.status, 200);
	const got = await handle(new Request(`http://relay/v1/blobs/${id}`, { headers: { authorization: `Bearer ${t}` } }), r.deps);
	assert.equal(await got.text(), big);
	assert.equal((await handle(new Request("http://relay/v1/blobs/blobMISSINGMISSING00", { headers: { authorization: `Bearer ${t}` } }), r.deps)).status, 404);
});

test("pings name the device that caused them, including lease changes that don't move seq", async () => {
	const r = relay();
	const mac = await r.signIn("MacBook");
	const macId = (await r.call("GET", "/v1/me", undefined, mac)).body.device.id;
	await r.call("POST", "/v1/records", { writes: [{ id: "recLESSON01", baseRev: 0, payload: "AAAA" }] }, mac);
	await r.call("PUT", "/v1/leases/recLESSON01", { ttlMs: 120_000 }, mac);
	await r.call("DELETE", "/v1/leases/recLESSON01", undefined, mac);
	assert.equal(r.pings.length, 3);
	assert.ok(r.pings.every((p) => p.by === macId));
	// The lease ping and the release carry the record's seq: a client that
	// deduped by seq alone would miss them, so it must look at `by`.
	assert.equal(r.pings[1]!.seq, r.pings[0]!.seq);
	assert.equal(r.pings[2]!.seq, r.pings[0]!.seq);
});
