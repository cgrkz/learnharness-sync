/**
 * The vault: everything the relay stores for its one owner, on SQLite.
 *
 * The relay never sees plaintext. Records are opaque IDs with encrypted
 * payloads (base64 strings), a revision for compare-and-swap, and a global
 * sequence number for change feeds. Runs unchanged inside the Cloudflare
 * Durable Object (ctx.storage.sql) and in Node tests (node:sqlite).
 */
import { createHash, randomBytes } from "node:crypto";

/** The subset of SQL access the vault needs (Durable Object SqlStorage shape). */
export interface Sql {
	exec(query: string, ...params: SqlValue[]): { toArray(): Record<string, SqlValue>[] };
	transaction<T>(fn: () => T): T;
}
export type SqlValue = string | number | null;

export interface Device {
	id: string;
	name: string;
	platform: string;
	createdAt: number;
	lastSeenAt: number;
}

export interface Keyring {
	version: number;
	/** Opaque to the relay: the client's wrapped data key + KDF parameters. */
	data: string;
	updatedAt: number;
}

export interface RecordWrite {
	id: string;
	baseRev: number;
	deleted?: boolean;
	/** base64 ciphertext. A tombstone with null keeps the record's last
	 *  encrypted copy (the 30-day trash). */
	payload: string | null;
}

export interface StoredRecord {
	id: string;
	rev: number;
	seq: number;
	deleted: boolean;
	payload: string | null;
	updatedAt: number;
	deviceId: string;
}

export type WriteResult =
	| { id: string; ok: true; rev: number; seq: number }
	| { id: string; ok: false; current: StoredRecord | null };

export interface Lease {
	id: string;
	deviceId: string;
	expiresAt: number;
}

/** Record IDs: base64url-ish tokens the client derives; never paths. */
const RECORD_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** SQLite in a Durable Object caps a value at 2 MB: payloads are chunked. */
export const CHUNK_CHARS = 1_000_000;
export const MAX_PAYLOAD_CHARS = 64 * 1024 * 1024;
export const TRASH_KEEP_MS = 30 * 24 * 3600 * 1000;
export const MAX_LEASE_MS = 10 * 60 * 1000;
const BLOB_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** 50 MB files: about 67 MB of base64 (Workers accept 100 MB requests). */
export const MAX_BLOB_CHARS = 70 * 1024 * 1024;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export class Vault {
	private readonly sql: Sql;
	private readonly now: () => number;

	constructor(sql: Sql, now: () => number = () => Date.now()) {
		this.sql = sql;
		this.now = now;
		this.migrate();
	}

	private migrate(): void {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS devices (
			id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, platform TEXT NOT NULL,
			created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS keyring (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS records (
			id TEXT PRIMARY KEY, rev INTEGER NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL,
			chunks INTEGER NOT NULL, size INTEGER NOT NULL, updated_at INTEGER NOT NULL, device_id TEXT NOT NULL)`);
		this.sql.exec(`CREATE INDEX IF NOT EXISTS records_seq ON records (seq)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS chunks (id TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, idx))`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, size INTEGER NOT NULL, chunks INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS blob_chunks (id TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, idx))`);
	}

	// ── Blobs (encrypted attachment files, content-addressed by the client) ──

	/** Store once: a blob's ID is derived from its content, so a second
	 *  upload of the same ID is a no-op. `data` is base64 ciphertext. */
	putBlob(id: string, data: string): { stored: boolean } {
		if (!BLOB_ID.test(id)) throw new VaultError(400, "invalid blob id");
		if (typeof data !== "string" || data.length === 0 || data.length > MAX_BLOB_CHARS) throw new VaultError(413, "file too large to sync");
		return this.sql.transaction(() => {
			if (this.sql.exec(`SELECT id FROM blobs WHERE id = ?`, id).toArray().length) return { stored: false };
			const chunks = Math.ceil(data.length / CHUNK_CHARS);
			for (let i = 0; i < chunks; i++) {
				this.sql.exec(`INSERT INTO blob_chunks (id, idx, data) VALUES (?, ?, ?)`, id, i, data.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS));
			}
			this.sql.exec(`INSERT INTO blobs (id, size, chunks, created_at) VALUES (?, ?, ?, ?)`, id, data.length, chunks, this.now());
			return { stored: true };
		});
	}

	hasBlob(id: string): boolean {
		return BLOB_ID.test(id) && this.sql.exec(`SELECT id FROM blobs WHERE id = ?`, id).toArray().length > 0;
	}

	getBlob(id: string): string | null {
		if (!this.hasBlob(id)) return null;
		return this.sql.exec(`SELECT data FROM blob_chunks WHERE id = ? ORDER BY idx`, id).toArray().map((r) => String(r.data)).join("");
	}

	// ── Devices ────────────────────────────────────────────────────────────

	registerDevice(name: string, platform: string): { device: Device; token: string } {
		const token = randomBytes(32).toString("base64url");
		const id = `dev_${randomBytes(6).toString("hex")}`;
		const at = this.now();
		const cleanName = name.trim().slice(0, 80) || "Device";
		const cleanPlatform = platform.trim().slice(0, 20) || "unknown";
		this.sql.exec(`INSERT INTO devices (id, token_hash, name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)`,
			id, sha256(token), cleanName, cleanPlatform, at, at);
		return { device: { id, name: cleanName, platform: cleanPlatform, createdAt: at, lastSeenAt: at }, token };
	}

	/** The device a bearer token belongs to, or null (unknown or revoked). */
	authenticate(token: string | null): Device | null {
		if (!token || token.length > 200) return null;
		const row = this.sql.exec(`SELECT id, name, platform, created_at, last_seen_at FROM devices WHERE token_hash = ? AND revoked_at IS NULL`, sha256(token)).toArray()[0];
		if (!row) return null;
		const at = this.now();
		// Coarse last-seen: one write a minute at most.
		if (at - Number(row.last_seen_at) > 60_000) this.sql.exec(`UPDATE devices SET last_seen_at = ? WHERE id = ?`, at, String(row.id));
		return { id: String(row.id), name: String(row.name), platform: String(row.platform), createdAt: Number(row.created_at), lastSeenAt: at };
	}

	listDevices(): Device[] {
		return this.sql.exec(`SELECT id, name, platform, created_at, last_seen_at FROM devices WHERE revoked_at IS NULL ORDER BY created_at`).toArray()
			.map((r) => ({ id: String(r.id), name: String(r.name), platform: String(r.platform), createdAt: Number(r.created_at), lastSeenAt: Number(r.last_seen_at) }));
	}

	revokeDevice(id: string): boolean {
		const known = this.sql.exec(`SELECT id FROM devices WHERE id = ? AND revoked_at IS NULL`, id).toArray().length > 0;
		if (known) {
			this.sql.exec(`UPDATE devices SET revoked_at = ? WHERE id = ?`, this.now(), id);
			this.sql.exec(`DELETE FROM leases WHERE device_id = ?`, id);
		}
		return known;
	}

	// ── Keyring ────────────────────────────────────────────────────────────

	getKeyring(): Keyring | null {
		const row = this.sql.exec(`SELECT version, data, updated_at FROM keyring WHERE id = 1`).toArray()[0];
		return row ? { version: Number(row.version), data: String(row.data), updatedAt: Number(row.updated_at) } : null;
	}

	/** Compare-and-swap: create when `expectedVersion` is 0 and none exists;
	 *  replace (passphrase change) when it matches the stored version. */
	putKeyring(data: string, expectedVersion: number): { ok: true; keyring: Keyring } | { ok: false; current: Keyring | null } {
		if (typeof data !== "string" || data.length === 0 || data.length > 16_384) throw new VaultError(400, "invalid keyring");
		return this.sql.transaction(() => {
			const current = this.getKeyring();
			if ((current?.version ?? 0) !== expectedVersion) return { ok: false as const, current };
			const keyring = { version: expectedVersion + 1, data, updatedAt: this.now() };
			this.sql.exec(`INSERT INTO keyring (id, version, data, updated_at) VALUES (1, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET version = excluded.version, data = excluded.data, updated_at = excluded.updated_at`,
			keyring.version, keyring.data, keyring.updatedAt);
			return { ok: true as const, keyring };
		});
	}

	// ── Records ────────────────────────────────────────────────────────────

	private nextSeq(): number {
		const row = this.sql.exec(`SELECT value FROM meta WHERE key = 'seq'`).toArray()[0];
		const next = (row ? Number(row.value) : 0) + 1;
		this.sql.exec(`INSERT INTO meta (key, value) VALUES ('seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(next));
		return next;
	}

	currentSeq(): number {
		const row = this.sql.exec(`SELECT value FROM meta WHERE key = 'seq'`).toArray()[0];
		return row ? Number(row.value) : 0;
	}

	private readPayload(id: string, chunks: number): string | null {
		if (chunks === 0) return null;
		const parts = this.sql.exec(`SELECT data FROM chunks WHERE id = ? ORDER BY idx`, id).toArray();
		return parts.map((p) => String(p.data)).join("");
	}

	getRecord(id: string): StoredRecord | null {
		const row = this.sql.exec(`SELECT id, rev, seq, deleted, chunks, updated_at, device_id FROM records WHERE id = ?`, id).toArray()[0];
		return row ? this.toRecord(row) : null;
	}

	private toRecord(row: Record<string, SqlValue>): StoredRecord {
		return {
			id: String(row.id), rev: Number(row.rev), seq: Number(row.seq), deleted: Number(row.deleted) === 1,
			payload: this.readPayload(String(row.id), Number(row.chunks)), updatedAt: Number(row.updated_at), deviceId: String(row.device_id),
		};
	}

	/** Each write is compare-and-swap on its own revision; the batch is
	 *  atomic as a whole only in that every accepted write lands together. */
	putRecords(deviceId: string, writes: RecordWrite[]): WriteResult[] {
		if (!Array.isArray(writes) || writes.length === 0 || writes.length > 500) throw new VaultError(400, "between 1 and 500 writes per batch");
		for (const w of writes) {
			if (!w || typeof w.id !== "string" || !RECORD_ID.test(w.id)) throw new VaultError(400, "invalid record id");
			if (!Number.isInteger(w.baseRev) || w.baseRev < 0) throw new VaultError(400, "invalid baseRev");
			if (w.payload !== null && (typeof w.payload !== "string" || w.payload.length > MAX_PAYLOAD_CHARS)) throw new VaultError(400, "invalid payload");
			if (!w.deleted && w.payload === null) throw new VaultError(400, "a live record needs a payload");
		}
		return this.sql.transaction(() => writes.map((w) => {
			const row = this.sql.exec(`SELECT rev FROM records WHERE id = ?`, w.id).toArray()[0];
			const rev = row ? Number(row.rev) : 0;
			if (rev !== w.baseRev) return { id: w.id, ok: false as const, current: this.getRecord(w.id) };
			const seq = this.nextSeq();
			const at = this.now();
			let chunks: number;
			let size: number;
			if (w.deleted && w.payload === null) {
				// Delete, keeping the last copy for the trash.
				const kept = this.sql.exec(`SELECT chunks, size FROM records WHERE id = ?`, w.id).toArray()[0];
				chunks = kept ? Number(kept.chunks) : 0;
				size = kept ? Number(kept.size) : 0;
			} else {
				this.sql.exec(`DELETE FROM chunks WHERE id = ?`, w.id);
				const payload = w.payload ?? "";
				chunks = payload ? Math.ceil(payload.length / CHUNK_CHARS) : 0;
				size = payload.length;
				for (let i = 0; i < chunks; i++) {
					this.sql.exec(`INSERT INTO chunks (id, idx, data) VALUES (?, ?, ?)`, w.id, i, payload.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS));
				}
			}
			this.sql.exec(`INSERT INTO records (id, rev, seq, deleted, chunks, size, updated_at, device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET rev = excluded.rev, seq = excluded.seq, deleted = excluded.deleted, chunks = excluded.chunks,
				size = excluded.size, updated_at = excluded.updated_at, device_id = excluded.device_id`,
			w.id, rev + 1, seq, w.deleted ? 1 : 0, chunks, size, at, deviceId);
			return { id: w.id, ok: true as const, rev: rev + 1, seq };
		}));
	}

	/** Records written after `since`, oldest first, capped by count and by
	 *  payload size so a first sync of a big library arrives in pages. */
	changes(since: number, limit = 200, maxChars = 8 * 1024 * 1024): { records: StoredRecord[]; cursor: number; more: boolean } {
		const rows = this.sql.exec(`SELECT id, rev, seq, deleted, chunks, size, updated_at, device_id FROM records WHERE seq > ? ORDER BY seq LIMIT ?`,
			Math.max(0, Math.floor(since)), Math.min(Math.max(1, Math.floor(limit)), 1000) + 1).toArray();
		const records: StoredRecord[] = [];
		let chars = 0;
		for (const row of rows) {
			if (records.length >= limit) break;
			const size = Number(row.size);
			if (records.length > 0 && chars + size > maxChars) break;
			chars += size;
			records.push(this.toRecord(row));
		}
		const cursor = records.length ? records[records.length - 1]!.seq : Math.max(0, Math.floor(since));
		return { records, cursor, more: rows.length > records.length };
	}

	/** Tombstones older than the trash window lose their encrypted copy. */
	purgeTrash(): number {
		const cutoff = this.now() - TRASH_KEEP_MS;
		const stale = this.sql.exec(`SELECT id FROM records WHERE deleted = 1 AND chunks > 0 AND updated_at < ?`, cutoff).toArray();
		for (const r of stale) {
			this.sql.exec(`DELETE FROM chunks WHERE id = ?`, String(r.id));
			this.sql.exec(`UPDATE records SET chunks = 0, size = 0 WHERE id = ?`, String(r.id));
		}
		return stale.length;
	}

	// ── Leases ("a reply is running on this device") ──────────────────────

	putLease(id: string, deviceId: string, ttlMs: number): { ok: true; lease: Lease } | { ok: false; lease: Lease } {
		if (!RECORD_ID.test(id)) throw new VaultError(400, "invalid record id");
		const ttl = Math.min(Math.max(5_000, Math.floor(ttlMs)), MAX_LEASE_MS);
		return this.sql.transaction(() => {
			const at = this.now();
			const held = this.leases().find((l) => l.id === id);
			if (held && held.deviceId !== deviceId) return { ok: false as const, lease: held };
			const lease = { id, deviceId, expiresAt: at + ttl };
			this.sql.exec(`INSERT INTO leases (id, device_id, expires_at) VALUES (?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id, expires_at = excluded.expires_at`, id, deviceId, lease.expiresAt);
			return { ok: true as const, lease };
		});
	}

	deleteLease(id: string, deviceId: string): void {
		this.sql.exec(`DELETE FROM leases WHERE id = ? AND device_id = ?`, id, deviceId);
	}

	leases(): Lease[] {
		const at = this.now();
		this.sql.exec(`DELETE FROM leases WHERE expires_at <= ?`, at);
		return this.sql.exec(`SELECT id, device_id, expires_at FROM leases ORDER BY id`).toArray()
			.map((r) => ({ id: String(r.id), deviceId: String(r.device_id), expiresAt: Number(r.expires_at) }));
	}
}

export class VaultError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}
