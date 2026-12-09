/**
 * The device's data directory as sync units (sync/DESIGN.md "Units").
 *
 *   chat:<id>              one lesson/practice file (chats/<id>.json)
 *   job:<id>               a FINISHED background job (jobs/<id>.json); running
 *                          jobs stay local — another device would re-spawn them
 *   line:<ledger>:<sha256> one line of graph/{nodes,chains,sessions,coverage}.jsonl
 *   source:<id>            one entry of graph/sources.json
 *   file:<relative path>   a small whole file: folder organisation, graph
 *                          display, custom themes, prompt overrides
 *   att:<sha256(path)>     a file the tutor opened (read / pdf) on some device:
 *                          its original path, size, content hash and blob ID
 *                          (the encrypted bytes live in the relay's blob store;
 *                          sync/attachments.ts uploads and fetches them)
 *   settings               the synced part of settings.json (appearance, tutor
 *                          behaviour, graph, compaction, dictation language);
 *                          models, keys, file access, Claude Code stay local
 *
 * Positions (graph layout) are per device: each screen lays out its own graph.
 * Takes the data root explicitly so tests run on temp directories.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { removeLeftoverTemps, writeFileAtomicSync } from "../store/atomic-write.ts";

export const LEDGERS = ["nodes", "chains", "sessions", "coverage"] as const;
type Ledger = (typeof LEDGERS)[number];

const ID = /^[A-Za-z0-9_-]+$/;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Fixed files synced whole (relative to the data root). */
const GRAPH_FILES = ["graph/source-organization.json", "graph/render-settings.json"];

/** The settings.json sections that follow you between devices. */
export function syncedSettings(raw: unknown): Record<string, unknown> {
	const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	if (s.appearance !== undefined) out.appearance = s.appearance;
	const agent = s.agent as Record<string, unknown> | undefined;
	if (agent && typeof agent === "object") {
		const shared: Record<string, unknown> = {};
		for (const key of ["tools", "search", "graphTools", "prompts"]) if (agent[key] !== undefined) shared[key] = agent[key];
		if (Object.keys(shared).length) out.agent = shared;
	}
	if (s.graph !== undefined) out.graph = s.graph;
	if (s.compaction !== undefined) out.compaction = s.compaction;
	const dictation = s.dictation as Record<string, unknown> | undefined;
	if (dictation?.language !== undefined) out.dictation = { language: dictation.language };
	return out;
}

/** Local settings with the synced sections replaced by `shared`. */
export function mergeSettings(local: unknown, shared: Record<string, unknown>): Record<string, unknown> {
	const base = { ...((local && typeof local === "object" ? local : { version: 1 }) as Record<string, unknown>) };
	for (const key of ["appearance", "graph", "compaction"]) {
		if (shared[key] === undefined) delete base[key];
		else base[key] = shared[key];
	}
	const agent = { ...((base.agent as Record<string, unknown>) ?? {}) };
	const sharedAgent = (shared.agent ?? {}) as Record<string, unknown>;
	for (const key of ["tools", "search", "graphTools", "prompts"]) {
		if (sharedAgent[key] === undefined) delete agent[key];
		else agent[key] = sharedAgent[key];
	}
	if (Object.keys(agent).length) base.agent = agent;
	else delete base.agent;
	const dictation = { ...((base.dictation as Record<string, unknown>) ?? {}) };
	const language = (shared.dictation as Record<string, unknown> | undefined)?.language;
	if (language === undefined) delete dictation.language;
	else dictation.language = language;
	if (Object.keys(dictation).length) base.dictation = dictation;
	else delete base.dictation;
	return base;
}

export class LocalData {
	readonly root: string;
	private readonly statCache = new Map<string, { mtimeMs: number; size: number; hash: string }>();

	constructor(root: string) {
		this.root = root;
	}

	private p(...parts: string[]): string {
		return path.join(this.root, ...parts);
	}

	// ── Hashing (the same rule for scans and for values just written) ────────

	hashValue(unit: string, value: unknown): string {
		return typeof value === "string" ? sha(value) : sha(JSON.stringify(value));
	}

	/** JSON file hash, cached by mtime + size (lesson files can be large). */
	private jsonFileHash(file: string): string | null {
		let st: fs.Stats;
		try {
			st = fs.statSync(file);
		} catch {
			return null;
		}
		const hit = this.statCache.get(file);
		if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.hash;
		try {
			const hash = sha(JSON.stringify(JSON.parse(fs.readFileSync(file, "utf-8"))));
			this.statCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, hash });
			return hash;
		} catch {
			return null; // mid-write or corrupt: skip this round
		}
	}

	private listDir(dir: string): string[] {
		try {
			return fs.readdirSync(dir);
		} catch {
			return [];
		}
	}

	private ledgerLines(ledger: Ledger): string[] {
		try {
			return fs.readFileSync(this.p("graph", `${ledger}.jsonl`), "utf-8").split("\n").filter((l) => l.trim().length > 0);
		} catch {
			return [];
		}
	}

	private readJson(file: string): unknown {
		try {
			return JSON.parse(fs.readFileSync(file, "utf-8"));
		} catch {
			return undefined;
		}
	}

	private fileUnits(): string[] {
		const out = GRAPH_FILES.filter((rel) => fs.existsSync(this.p(rel))).map((rel) => `file:${rel}`);
		for (const name of this.listDir(this.p("themes"))) if (name.endsWith(".json") && ID.test(name.slice(0, -5))) out.push(`file:themes/${name}`);
		const walk = (rel: string) => {
			for (const entry of (() => { try { return fs.readdirSync(this.p(rel), { withFileTypes: true }); } catch { return []; } })()) {
				const child = `${rel}/${entry.name}`;
				if (entry.isDirectory() && ID.test(entry.name)) walk(child);
				else if (entry.isFile() && /^[A-Za-z0-9_.-]+\.md$/.test(entry.name)) out.push(`file:${child}`);
			}
		};
		walk("prompts");
		return out;
	}

	// ── Scan ──────────────────────────────────────────────────────────────

	/** Every unit present on this device → its content hash. */
	scan(): Map<string, string> {
		const units = new Map<string, string>();
		for (const name of this.listDir(this.p("chats"))) {
			if (!name.endsWith(".json") || !ID.test(name.slice(0, -5))) continue;
			const hash = this.jsonFileHash(this.p("chats", name));
			if (hash) units.set(`chat:${name.slice(0, -5)}`, hash);
		}
		for (const name of this.listDir(this.p("jobs"))) {
			if (!name.endsWith(".json") || !ID.test(name.slice(0, -5))) continue;
			const job = this.readJson(this.p("jobs", name)) as { status?: string } | undefined;
			if (!job || job.status === "running") continue;
			units.set(`job:${name.slice(0, -5)}`, this.hashValue("job", job));
		}
		for (const ledger of LEDGERS) for (const line of this.ledgerLines(ledger)) units.set(`line:${ledger}:${sha(line)}`, sha(line));
		const sources = this.readJson(this.p("graph", "sources.json"));
		if (sources && typeof sources === "object") {
			for (const [id, entry] of Object.entries(sources as Record<string, unknown>)) units.set(`source:${id}`, this.hashValue("source", entry));
		}
		for (const unit of this.fileUnits()) {
			const text = this.read(unit);
			if (typeof text === "string") units.set(unit, sha(text));
		}
		for (const [key, entry] of Object.entries(this.attachmentIndex())) units.set(key, this.hashValue("att", entry));
		const settings = this.read("settings") as Record<string, unknown>;
		if (settings && Object.keys(settings).length) units.set("settings", this.hashValue("settings", settings));
		return units;
	}

	// ── The attachment index (data/sync/attachments.json, unit per entry) ──

	attachmentIndex(): Record<string, AttachmentEntry> {
		const raw = this.readJson(this.p("sync", "attachments.json"));
		return raw && typeof raw === "object" ? (raw as Record<string, AttachmentEntry>) : {};
	}

	private writeAttachmentIndex(index: Record<string, AttachmentEntry>): void {
		fs.mkdirSync(this.p("sync"), { recursive: true });
		writeFileAtomicSync(this.p("sync", "attachments.json"), JSON.stringify(index, null, "\t"));
	}

	// ── Read / write / remove one unit ──────────────────────────────────────

	read(unit: string): unknown {
		const [kind, ...rest] = unit.split(":");
		const arg = rest.join(":");
		switch (kind) {
			case "chat":
				return ID.test(arg) ? this.readJson(this.p("chats", `${arg}.json`)) : undefined;
			case "job": {
				const job = ID.test(arg) ? (this.readJson(this.p("jobs", `${arg}.json`)) as { status?: string } | undefined) : undefined;
				return job && job.status !== "running" ? job : undefined;
			}
			case "line": {
				const [ledger, hash] = arg.split(":") as [Ledger, string];
				return LEDGERS.includes(ledger) ? this.ledgerLines(ledger).find((l) => sha(l) === hash) : undefined;
			}
			case "source": {
				const map = this.readJson(this.p("graph", "sources.json")) as Record<string, unknown> | undefined;
				return map && typeof map === "object" ? map[arg] : undefined;
			}
			case "file": {
				const file = this.safeFile(arg);
				try {
					return file ? fs.readFileSync(file, "utf-8") : undefined;
				} catch {
					return undefined;
				}
			}
			case "settings": {
				const raw = this.readJson(this.p("settings.json"));
				return raw === undefined ? undefined : syncedSettings(raw);
			}
			case "att":
				return this.attachmentIndex()[unit];
			default:
				return undefined;
		}
	}

	/** Only the synced file locations, never anything else under the root. */
	private safeFile(rel: string): string | null {
		const ok = GRAPH_FILES.includes(rel)
			|| /^themes\/[A-Za-z0-9_-]+\.json$/.test(rel)
			|| /^prompts(\/[A-Za-z0-9_-]+)*\/[A-Za-z0-9_.-]+\.md$/.test(rel);
		return ok && !rel.split("/").includes("..") ? this.p(...rel.split("/")) : null;
	}

	write(unit: string, value: unknown): void {
		const [kind, ...rest] = unit.split(":");
		const arg = rest.join(":");
		switch (kind) {
			case "chat":
			case "job": {
				if (!ID.test(arg) || !value || typeof value !== "object") throw new Error(`bad ${kind} unit`);
				const dir = this.p(kind === "chat" ? "chats" : "jobs");
				fs.mkdirSync(dir, { recursive: true });
				writeFileAtomicSync(path.join(dir, `${arg}.json`), JSON.stringify(value, null, "\t"), { allowInPlaceFallback: true });
				return;
			}
			case "line": {
				const [ledger, hash] = arg.split(":") as [Ledger, string];
				if (!LEDGERS.includes(ledger) || typeof value !== "string" || sha(value) !== hash || value.includes("\n")) throw new Error("bad graph line");
				if (this.ledgerLines(ledger).some((l) => sha(l) === hash)) return;
				const file = this.p("graph", `${ledger}.jsonl`);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				// A missing trailing newline (a crash mid-append) must not glue lines.
				let prefix = "";
				try {
					const st = fs.statSync(file);
					if (st.size > 0) {
						const fd = fs.openSync(file, "r");
						const last = Buffer.alloc(1);
						fs.readSync(fd, last, 0, 1, st.size - 1);
						fs.closeSync(fd);
						if (last.toString() !== "\n") prefix = "\n";
					}
				} catch {
					// No file yet.
				}
				fs.appendFileSync(file, `${prefix}${value}\n`, "utf-8");
				return;
			}
			case "source": {
				const file = this.p("graph", "sources.json");
				const map = { ...((this.readJson(file) as Record<string, unknown>) ?? {}) };
				map[arg] = value;
				fs.mkdirSync(path.dirname(file), { recursive: true });
				writeFileAtomicSync(file, JSON.stringify(map, null, "\t"), { allowInPlaceFallback: true });
				return;
			}
			case "file": {
				const file = this.safeFile(arg);
				if (!file || typeof value !== "string") throw new Error("bad file unit");
				fs.mkdirSync(path.dirname(file), { recursive: true });
				writeFileAtomicSync(file, value, { allowInPlaceFallback: true });
				return;
			}
			case "settings": {
				const file = this.p("settings.json");
				const merged = mergeSettings(this.readJson(file), (value ?? {}) as Record<string, unknown>);
				writeFileAtomicSync(file, JSON.stringify(merged, null, "\t"), { allowInPlaceFallback: true });
				return;
			}
			case "att": {
				const entry = value as AttachmentEntry;
				if (!entry || typeof entry.path !== "string" || typeof entry.blob !== "string" || unit !== attachmentUnit(entry.path)) throw new Error("bad attachment");
				this.writeAttachmentIndex({ ...this.attachmentIndex(), [unit]: entry });
				return;
			}
			default:
				throw new Error(`unknown unit ${unit}`);
		}
	}

	remove(unit: string): void {
		const [kind, ...rest] = unit.split(":");
		const arg = rest.join(":");
		switch (kind) {
			case "chat":
			case "job": {
				if (!ID.test(arg)) return;
				const file = this.p(kind === "chat" ? "chats" : "jobs", `${arg}.json`);
				try {
					fs.unlinkSync(file);
				} catch {
					// Already gone.
				}
				removeLeftoverTemps(file);
				this.statCache.delete(file);
				return;
			}
			case "line": {
				const [ledger, hash] = arg.split(":") as [Ledger, string];
				if (!LEDGERS.includes(ledger)) return;
				const lines = this.ledgerLines(ledger);
				const kept = lines.filter((l) => sha(l) !== hash);
				if (kept.length === lines.length) return;
				writeFileAtomicSync(this.p("graph", `${ledger}.jsonl`), kept.length ? `${kept.join("\n")}\n` : "");
				return;
			}
			case "source": {
				const file = this.p("graph", "sources.json");
				const map = { ...((this.readJson(file) as Record<string, unknown>) ?? {}) };
				if (!(arg in map)) return;
				delete map[arg];
				writeFileAtomicSync(file, JSON.stringify(map, null, "\t"), { allowInPlaceFallback: true });
				return;
			}
			case "file": {
				const file = this.safeFile(arg);
				if (!file) return;
				try {
					fs.unlinkSync(file);
				} catch {
					// Already gone.
				}
				return;
			}
			case "settings":
				return; // settings are never deleted, only changed
			case "att": {
				const index = this.attachmentIndex();
				if (!(unit in index)) return;
				delete index[unit];
				this.writeAttachmentIndex(index);
				return;
			}
			default:
				return;
		}
	}

	/** Last-modified time of the file behind a unit (for last-writer-wins). */
	modifiedAt(unit: string): number {
		const [kind, ...rest] = unit.split(":");
		const arg = rest.join(":");
		if (kind === "att") return this.attachmentIndex()[unit]?.recordedAt ?? 0;
		const file = kind === "chat" ? this.p("chats", `${arg}.json`)
			: kind === "job" ? this.p("jobs", `${arg}.json`)
				: kind === "source" ? this.p("graph", "sources.json")
					: kind === "settings" ? this.p("settings.json")
						: kind === "file" ? this.safeFile(arg) : null;
		try {
			return file ? fs.statSync(file).mtimeMs : 0;
		} catch {
			return 0;
		}
	}
}

/** A file the tutor opened, as the attachment index records it. */
export interface AttachmentEntry {
	/** The absolute path the tutor used on the device that has the file. */
	path: string;
	size: number;
	/** sha256 of the plain file. */
	sha256: string;
	/** The relay blob holding the encrypted bytes. */
	blob: string;
	recordedAt: number;
	/** The path as the tutor typed it, when it was `~/…` or relative (they
	 *  mean the other device's home, so a lookup by absolute path misses). */
	asTyped?: string[];
}

export function attachmentUnit(filePath: string): string {
	return `att:${sha(filePath)}`;
}
