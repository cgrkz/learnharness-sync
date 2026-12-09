import assert from "node:assert/strict";
import test from "node:test";
import { createKeyring, open, recordIdFor, rewrapKeyring, seal, unlockKeyring, WrongPassphraseError } from "../src/sync/crypto.ts";

test("a keyring made on one device unlocks on another with the same passphrase, and not with a wrong one", async () => {
	const { keyring, keys } = await createKeyring("correct horse battery");
	const again = await unlockKeyring(keyring, "correct horse battery");
	assert.ok(again.dataKey.equals(keys.dataKey));
	assert.ok(again.enc.equals(keys.enc));
	await assert.rejects(unlockKeyring(keyring, "wrong horse battery"), WrongPassphraseError);
	await assert.rejects(createKeyring("short"), /at least 8/);
	assert.ok(!keyring.includes(keys.dataKey.toString("base64")), "the data key never appears in the clear");
});

test("changing the passphrase keeps the same data key (no re-encryption)", async () => {
	const { keys } = await createKeyring("first passphrase");
	const rewrapped = await rewrapKeyring(keys, "second passphrase");
	assert.ok((await unlockKeyring(rewrapped, "second passphrase")).dataKey.equals(keys.dataKey));
	await assert.rejects(unlockKeyring(rewrapped, "first passphrase"), WrongPassphraseError);
});

test("payloads round-trip, are bound to their record ID, and reject tampering", async () => {
	const { keys } = await createKeyring("a long passphrase");
	const id = recordIdFor(keys, "chat:chat_abc_123");
	assert.match(id, /^[A-Za-z0-9_-]{32}$/);
	assert.equal(recordIdFor(keys, "chat:chat_abc_123"), id, "stable per unit");
	assert.notEqual(recordIdFor(keys, "chat:chat_abc_124"), id);
	const value = { unit: "chat:chat_abc_123", title: "Teach me how binary search works", messages: [1, 2, 3] };
	const sealed = seal(keys, id, value);
	assert.ok(!Buffer.from(sealed, "base64").toString("latin1").includes("binary search"), "titles are encrypted");
	assert.deepEqual(open(keys, id, sealed), value);
	assert.throws(() => open(keys, recordIdFor(keys, "chat:other"), sealed), "a payload can't be replayed under another ID");
	const bytes = Buffer.from(sealed, "base64");
	bytes.writeUInt8(bytes.readUInt8(20) ^ 1, 20);
	assert.throws(() => open(keys, id, bytes.toString("base64")));
	const { keys: otherKeys } = await createKeyring("someone elses key");
	assert.throws(() => open(otherKeys, id, sealed));
});
