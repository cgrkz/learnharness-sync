/**
 * Sync encryption (sync/DESIGN.md "Encryption"). Everything that leaves the
 * device is sealed here; the relay sees opaque IDs and ciphertext only.
 *
 *  - A random 32-byte data key (DK) encrypts all records.
 *  - The keyring stored on the relay holds DK sealed under a key derived
 *    from your passphrase (scrypt). Changing the passphrase re-seals DK;
 *    no record is re-encrypted.
 *  - HKDF(DK) yields separate keys for payloads and for record IDs.
 *  - Payload = 0x01 ‖ nonce(12) ‖ AES-256-GCM(gzip(JSON)) ‖ tag(16), with
 *    the record ID as associated data (a payload can't be replayed under
 *    another record's ID).
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

const KEYRING_AAD = Buffer.from("lh-sync keyring v1");
const PAYLOAD_VERSION = 1;
/** scrypt cost: ~32 MB and a fraction of a second on a phone, once per device. */
export const KDF_PARAMS = { N: 1 << 15, r: 8, p: 1 } as const;

export interface SyncKeys {
	/** The data key itself (kept to re-seal the keyring on a passphrase change). */
	dataKey: Buffer;
	enc: Buffer;
	id: Buffer;
}

interface KeyringFile {
	v: 1;
	kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
	nonce: string;
	sealed: string;
}

export class WrongPassphraseError extends Error {
	constructor() {
		super("That passphrase doesn't unlock your synced data.");
	}
}

function kdf(passphrase: string, salt: Buffer, params: { N: number; r: number; p: number }): Promise<Buffer> {
	if (passphrase.length < 8) return Promise.reject(new Error("Use a passphrase of at least 8 characters."));
	return new Promise((resolve, reject) => {
		scrypt(passphrase.normalize("NFKC"), salt, 32, { ...params, maxmem: 128 * params.N * params.r * 2 }, (err, key) => (err ? reject(err) : resolve(key)));
	});
}

export function keysFromDataKey(dataKey: Buffer): SyncKeys {
	if (dataKey.length !== 32) throw new Error("data key must be 32 bytes");
	const derive = (label: string) => Buffer.from(hkdfSync("sha256", dataKey, Buffer.alloc(0), Buffer.from(label), 32));
	return { dataKey, enc: derive("lh-sync payload v1"), id: derive("lh-sync record-id v1") };
}

async function sealDataKey(dataKey: Buffer, passphrase: string): Promise<string> {
	const salt = randomBytes(16);
	const kek = await kdf(passphrase, salt, KDF_PARAMS);
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", kek, nonce).setAAD(KEYRING_AAD);
	const sealed = Buffer.concat([cipher.update(dataKey), cipher.final(), cipher.getAuthTag()]);
	const file: KeyringFile = { v: 1, kdf: { name: "scrypt", ...KDF_PARAMS, salt: salt.toString("base64") }, nonce: nonce.toString("base64"), sealed: sealed.toString("base64") };
	return JSON.stringify(file);
}

/** First device: a fresh data key, sealed under the passphrase. */
export async function createKeyring(passphrase: string): Promise<{ keyring: string; keys: SyncKeys }> {
	const dataKey = randomBytes(32);
	return { keyring: await sealDataKey(dataKey, passphrase), keys: keysFromDataKey(dataKey) };
}

/** Another device (or a passphrase check): open the stored keyring. */
export async function unlockKeyring(keyring: string, passphrase: string): Promise<SyncKeys> {
	let file: KeyringFile;
	try {
		file = JSON.parse(keyring) as KeyringFile;
	} catch {
		throw new Error("The synced keyring is unreadable.");
	}
	if (file.v !== 1 || file.kdf?.name !== "scrypt") throw new Error("This keyring was made by a newer LearnHarness.");
	const { N, r, p } = file.kdf;
	if (![N, r, p].every((n) => Number.isInteger(n) && n > 0) || N > 1 << 20) throw new Error("The synced keyring is unreadable.");
	const kek = await kdf(passphrase, Buffer.from(file.kdf.salt, "base64"), { N, r, p });
	const sealed = Buffer.from(file.sealed, "base64");
	try {
		const decipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(file.nonce, "base64")).setAAD(KEYRING_AAD);
		decipher.setAuthTag(sealed.subarray(sealed.length - 16));
		const dataKey = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
		return keysFromDataKey(dataKey);
	} catch {
		throw new WrongPassphraseError();
	}
}

/** Change passphrase: the same data key under a new passphrase. */
export function rewrapKeyring(keys: SyncKeys, newPassphrase: string): Promise<string> {
	return sealDataKey(keys.dataKey, newPassphrase);
}

/** The opaque relay ID for a local unit ("chat:<id>", "line:nodes:<hash>"…). */
export function recordIdFor(keys: SyncKeys, unitKey: string): string {
	return createHmac("sha256", keys.id).update(unitKey).digest("base64url").slice(0, 32);
}

export function seal(keys: SyncKeys, recordId: string, value: unknown): string {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", keys.enc, nonce).setAAD(Buffer.from(recordId));
	const body = gzipSync(Buffer.from(JSON.stringify(value)));
	return Buffer.concat([Buffer.from([PAYLOAD_VERSION]), nonce, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

export function open<T = unknown>(keys: SyncKeys, recordId: string, payload: string): T {
	const raw = Buffer.from(payload, "base64");
	if (raw.length < 1 + 12 + 16 || raw[0] !== PAYLOAD_VERSION) throw new Error("unreadable sync record");
	const decipher = createDecipheriv("aes-256-gcm", keys.enc, raw.subarray(1, 13)).setAAD(Buffer.from(recordId));
	decipher.setAuthTag(raw.subarray(raw.length - 16));
	const body = Buffer.concat([decipher.update(raw.subarray(13, raw.length - 16)), decipher.final()]);
	return JSON.parse(gunzipSync(body).toString("utf-8")) as T;
}

/** Equality for secrets of the same length (credential checks). */
export function sameBytes(a: Buffer, b: Buffer): boolean {
	return a.length === b.length && timingSafeEqual(a, b);
}

/** Attachment files: raw bytes, sealed like records (no JSON), bound to their blob ID. */
export function sealBytes(keys: SyncKeys, blobId: string, bytes: Buffer): string {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", keys.enc, nonce).setAAD(Buffer.from(`blob:${blobId}`));
	return Buffer.concat([Buffer.from([PAYLOAD_VERSION]), nonce, cipher.update(gzipSync(bytes)), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

export function openBytes(keys: SyncKeys, blobId: string, sealed: string): Buffer {
	const raw = Buffer.from(sealed, "base64");
	if (raw.length < 1 + 12 + 16 || raw[0] !== PAYLOAD_VERSION) throw new Error("unreadable synced file");
	const decipher = createDecipheriv("aes-256-gcm", keys.enc, raw.subarray(1, 13)).setAAD(Buffer.from(`blob:${blobId}`));
	decipher.setAuthTag(raw.subarray(raw.length - 16));
	return gunzipSync(Buffer.concat([decipher.update(raw.subarray(13, raw.length - 16)), decipher.final()]));
}

/** A file's blob ID: keyed by content, so the same file is stored once and
 *  the relay can't recognise a known file by its hash. */
export function blobIdFor(keys: SyncKeys, contentSha256: string): string {
	return createHmac("sha256", keys.id).update(`blob:${contentSha256}`).digest("base64url").slice(0, 40);
}
