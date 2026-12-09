/**
 * Attachment sync (sync/DESIGN.md "Attachments"): the files the tutor
 * actually opened travel with your lessons.
 *
 *  - publish(): finds the paths of every `read` / `pdf` tool call in the
 *    lessons, and for each file that exists on THIS device uploads its
 *    encrypted bytes once (content-addressed blob) and records an index
 *    entry (an `att:` unit, synced like any other).
 *  - localPathFor(): when the tutor on another device asks for one of those
 *    paths and it doesn't exist there, the file is downloaded into
 *    data/sync/files/ and the tool reads that copy instead.
 *
 * The phone copies attached files as it always did; the Mac keeps reading
 * folders in place — only what the tutor opened is synced.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { blobIdFor, openBytes, sealBytes, type SyncKeys } from "./crypto.ts";
import { type AttachmentEntry, attachmentUnit, type LocalData } from "./local.ts";
import type { RelayClient } from "./relay-client.ts";

/** Files larger than this stay on their device (the relay accepts ~50 MB). */
export const MAX_ATTACHMENT_BYTES = 45 * 1024 * 1024;
/** "Big file" for the Wi-Fi-only preference. */
export const BIG_FILE_BYTES = 10 * 1024 * 1024;
const FILE_TOOLS = new Set(["read", "pdf"]);

/** The tutor resolves relative and ~ paths against home; so do we. */
export function absoluteToolPath(raw: string, home = os.homedir()): string {
	if (raw === "~" || raw.startsWith("~/")) return path.join(home, raw.slice(1));
	return path.resolve(home, raw);
}

/** Every path a lesson's `read` / `pdf` tool calls opened. */
export function openedFiles(chat: unknown, home = os.homedir()): string[] {
	return [...openedFileCalls(chat, home).keys()];
}

/** Absolute path → the paths as the tutor typed them (`~/notes.md`, `notes.md`). */
export function openedFileCalls(chat: unknown, home = os.homedir()): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>();
	const messages = (chat as { messages?: unknown[] } | null)?.messages;
	if (!Array.isArray(messages)) return out;
	for (const message of messages) {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			const p = part as { type?: string; name?: string; arguments?: { path?: unknown } };
			if (p?.type === "toolCall" && FILE_TOOLS.has(String(p.name)) && typeof p.arguments?.path === "string" && p.arguments.path.trim()) {
				const raw = p.arguments.path.trim();
				const absolute = absoluteToolPath(raw, home);
				if (!out.has(absolute)) out.set(absolute, new Set());
				if (!path.isAbsolute(raw)) out.get(absolute)!.add(raw);
			}
		}
	}
	return out;
}

export interface AttachmentsDeps {
	local: LocalData;
	relay: RelayClient;
	keys: SyncKeys;
	/** Where downloaded copies go (data/sync/files). */
	cacheDir: string;
	home?: string;
	/** True when a big file shouldn't download now (Wi-Fi-only on a metered network). */
	holdBigDownloads?: () => boolean;
	/** Override BIG_FILE_BYTES (tests). */
	bigFileBytes?: number;
}

export class WaitingForWifiError extends Error {
	constructor(size: number) {
		super(`This file (${Math.round(size / 1_000_000)} MB) is on your other device and will download on Wi-Fi (Settings → Sync).`);
	}
}

export class Attachments {
	private readonly deps: AttachmentsDeps;
	/** chat file hash → already scanned, so unchanged lessons aren't re-read. */
	private readonly scanned = new Map<string, string>();
	/** path → stat signature → content hash (big files aren't re-hashed). */
	private readonly hashes = new Map<string, { sig: string; sha: string }>();

	constructor(deps: AttachmentsDeps) {
		this.deps = deps;
	}

	private home(): string {
		return this.deps.home ?? os.homedir();
	}

	private fileHash(file: string, st: fs.Stats): string {
		const sig = `${st.size}:${st.mtimeMs}`;
		const hit = this.hashes.get(file);
		if (hit?.sig === sig) return hit.sha;
		const sha = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
		this.hashes.set(file, { sig, sha });
		return sha;
	}

	/** Upload what the tutor opened here and record it in the index. */
	async publish(): Promise<number> {
		const units = this.deps.local.scan();
		const index = this.deps.local.attachmentIndex();
		const wanted = new Map<string, Set<string>>();
		for (const [unit, hash] of units) {
			if (!unit.startsWith("chat:") || this.scanned.get(unit) === hash) continue;
			for (const [file, typed] of openedFileCalls(this.deps.local.read(unit), this.home())) {
				if (!wanted.has(file)) wanted.set(file, new Set());
				for (const raw of typed) wanted.get(file)!.add(raw);
			}
			this.scanned.set(unit, hash);
		}
		let uploaded = 0;
		for (const [file, typed] of wanted) {
			let st: fs.Stats;
			try {
				st = fs.statSync(file);
			} catch {
				continue; // not on this device (opened elsewhere, or moved)
			}
			if (!st.isFile() || st.size === 0 || st.size > MAX_ATTACHMENT_BYTES) continue;
			if (file.startsWith(this.deps.cacheDir + path.sep)) continue; // a synced copy, not an original
			const sha = this.fileHash(file, st);
			const unit = attachmentUnit(file);
			const asTyped = [...new Set([...(index[unit]?.asTyped ?? []), ...typed])].sort();
			if (index[unit]?.sha256 === sha && (index[unit]?.asTyped ?? []).length === asTyped.length) continue;
			const blob = blobIdFor(this.deps.keys, sha);
			if (!(await this.deps.relay.hasBlob(blob))) {
				await this.deps.relay.putBlob(blob, sealBytes(this.deps.keys, blob, fs.readFileSync(file)));
				uploaded++;
			}
			const entry: AttachmentEntry = { path: file, size: st.size, sha256: sha, blob, recordedAt: Date.now(), ...(asTyped.length ? { asTyped } : {}) };
			this.deps.local.write(unit, entry);
		}
		return uploaded;
	}

	/** Where a tool should read `raw` on this device: the path itself when
	 *  it exists, else a downloaded copy of the file another device synced. */
	async localPathFor(raw: string): Promise<string> {
		if (!raw) return raw;
		const absolute = absoluteToolPath(raw, this.home());
		if (fs.existsSync(absolute)) return raw;
		const index = this.deps.local.attachmentIndex();
		// `~/notes.md` or `notes.md` meant the other device's home: match the
		// path as the tutor typed it there.
		const entry = index[attachmentUnit(absolute)]
			?? (path.isAbsolute(raw) ? undefined : Object.values(index).find((e) => e.asTyped?.includes(raw.trim())));
		if (!entry) return raw;
		const copy = path.join(/* turbopackIgnore: true */ this.deps.cacheDir, entry.sha256.slice(0, 16), path.basename(entry.path) || "file");
		try {
			if (fs.statSync(copy).size === entry.size) return copy;
		} catch {
			// Not downloaded yet.
		}
		if (entry.size > (this.deps.bigFileBytes ?? BIG_FILE_BYTES) && this.deps.holdBigDownloads?.()) throw new WaitingForWifiError(entry.size);
		const sealed = await this.deps.relay.getBlob(entry.blob);
		if (sealed === null) return raw;
		const bytes = openBytes(this.deps.keys, entry.blob, sealed);
		if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw new Error("A synced file didn't match its fingerprint.");
		fs.mkdirSync(path.dirname(copy), { recursive: true });
		const tmp = `${copy}.part`;
		fs.writeFileSync(tmp, bytes);
		fs.renameSync(tmp, copy);
		return copy;
	}
}
