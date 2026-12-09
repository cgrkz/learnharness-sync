/**
 * Cloudflare entry: the Worker forwards /v1/* to one Durable Object (one
 * owner, one vault). The object keeps the SQLite vault, fans out change
 * notifications over hibernating WebSockets, and clears 30-day-old trash
 * with a daily alarm.
 */
import { DurableObject } from "cloudflare:workers";
import { type Sql, type SqlValue, Vault } from "./core.ts";
import { bearer, handle, type RelayEnv } from "./http.ts";

interface Env extends RelayEnv {
	VAULT: DurableObjectNamespace;
}

// Minimal Cloudflare runtime shapes (avoids a types package).
interface DurableObjectNamespace {
	idFromName(name: string): unknown;
	get(id: unknown): { fetch(request: Request): Promise<Response> };
}
interface SqlStorage {
	exec(query: string, ...bindings: SqlValue[]): { toArray(): Record<string, SqlValue>[] };
}
interface DurableObjectState {
	storage: {
		sql: SqlStorage;
		transactionSync<T>(fn: () => T): T;
		getAlarm(): Promise<number | null>;
		setAlarm(at: number): Promise<void>;
	};
	acceptWebSocket(ws: WebSocket, tags?: string[]): void;
	getWebSockets(tag?: string): WebSocket[];
}
declare const WebSocketPair: { new (): { 0: WebSocket; 1: WebSocket } };

const DAY_MS = 24 * 3600 * 1000;

export class VaultObject extends DurableObject<Env> {
	private readonly vault: Vault;
	private readonly state: DurableObjectState;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx as never, env);
		this.state = ctx;
		const sql: Sql = {
			exec: (query, ...params) => ctx.storage.sql.exec(query, ...params),
			transaction: (fn) => ctx.storage.transactionSync(fn),
		};
		this.vault = new Vault(sql);
		void ctx.storage.getAlarm().then((at) => (at === null ? ctx.storage.setAlarm(Date.now() + DAY_MS) : undefined));
	}

	/** `by` names the device whose write caused the ping, so it can ignore its own. */
	private notify(seq: number, by?: string): void {
		const message = JSON.stringify({ type: "changed", seq, ...(by ? { by } : {}) });
		for (const ws of this.state.getWebSockets()) {
			try {
				ws.send(message);
			} catch {
				// A socket closing mid-send: the next poll catches up.
			}
		}
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/v1/notify") {
			if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected a WebSocket", { status: 426 });
			const device = this.vault.authenticate(bearer(request));
			if (!device) return new Response("sign in again", { status: 401 });
			const pair = new WebSocketPair();
			this.state.acceptWebSocket(pair[1], [device.id]);
			pair[1].send(JSON.stringify({ type: "hello", seq: this.vault.currentSeq() }));
			return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": "lh-sync" } } as ResponseInit);
		}
		return handle(request, { vault: this.vault, env: this.env, notify: (seq, by) => this.notify(seq, by) });
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		// Clients only ping; answer with the current sequence.
		if (message === "ping") ws.send(JSON.stringify({ type: "pong", seq: this.vault.currentSeq() }));
	}

	async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		try {
			ws.close(code === 1005 ? 1000 : code, "bye");
		} catch {
			// Already closed.
		}
	}

	async alarm(): Promise<void> {
		this.vault.purgeTrash();
		this.vault.leases(); // drops expired leases
		await this.state.storage.setAlarm(Date.now() + DAY_MS);
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (!url.pathname.startsWith("/v1/")) return new Response("LearnHarness sync relay", { status: 404 });
		return env.VAULT.get(env.VAULT.idFromName("owner")).fetch(request);
	},
};
