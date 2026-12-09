/**
 * HTTP + WebSocket client for the sync relay (sync/relay, API v1).
 * Network failures surface as OfflineError, a revoked or unknown device as
 * SignedOutError; the engine maps them to its status.
 */

export interface RelayDevice {
	id: string;
	name: string;
	platform: string;
	createdAt: number;
	lastSeenAt: number;
}

export interface RelayRecord {
	id: string;
	rev: number;
	seq: number;
	deleted: boolean;
	payload: string | null;
	updatedAt: number;
	deviceId: string;
}

export interface RelayWrite {
	id: string;
	baseRev: number;
	deleted?: boolean;
	payload: string | null;
}

export type RelayWriteResult =
	| { id: string; ok: true; rev: number; seq: number }
	| { id: string; ok: false; current: RelayRecord | null };

export interface RelayLease {
	id: string;
	deviceId: string;
	expiresAt: number;
}

export class OfflineError extends Error {}
export class SignedOutError extends Error {}
export class RelayError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

type Fetch = typeof fetch;

async function call<T>(fetcher: Fetch, base: string, method: string, path: string, token: string | null, body?: unknown, okStatuses = [200]): Promise<{ status: number; body: T }> {
	let res: Response;
	try {
		res = await fetcher(new URL(path, base), {
			method,
			headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(60_000),
		});
	} catch (err) {
		throw new OfflineError(`Can't reach the sync relay (${(err as Error).message})`);
	}
	let parsed: unknown = null;
	try {
		parsed = await res.json();
	} catch {
		// Not JSON (a proxy page): handled by status below.
	}
	if (res.status === 401 && token) throw new SignedOutError("This device was signed out of sync.");
	if (!okStatuses.includes(res.status)) {
		throw new RelayError(res.status, String((parsed as { error?: string } | null)?.error ?? `relay answered ${res.status}`));
	}
	return { status: res.status, body: parsed as T };
}

/** One sign-in: Google ID token (production) or the local relay's dev secret. */
export async function registerDevice(relayUrl: string, auth: { idToken: string } | { devSecret: string }, device: { name: string; platform: string }, fetcher: Fetch = fetch): Promise<{ token: string; device: RelayDevice; email: string }> {
	const path = "idToken" in auth ? "/v1/auth/google" : "/v1/auth/dev";
	const body = "idToken" in auth ? { idToken: auth.idToken, device } : { secret: auth.devSecret, device };
	const { body: out } = await call<{ token: string; device: RelayDevice; email: string }>(fetcher, relayUrl, "POST", path, null, body);
	return out;
}

export class RelayClient {
	readonly url: string;
	private readonly token: string;
	private readonly fetcher: Fetch;

	constructor(url: string, token: string, fetcher: Fetch = fetch) {
		this.url = url;
		this.token = token;
		this.fetcher = fetcher;
	}

	private req<T>(method: string, path: string, body?: unknown, ok?: number[]) {
		return call<T>(this.fetcher, this.url, method, path, this.token, body, ok);
	}

	async me(): Promise<{ device: RelayDevice; seq: number }> {
		return (await this.req<{ device: RelayDevice; seq: number }>("GET", "/v1/me")).body;
	}

	async devices(): Promise<{ devices: RelayDevice[]; current: string }> {
		return (await this.req<{ devices: RelayDevice[]; current: string }>("GET", "/v1/devices")).body;
	}

	async removeDevice(id: string): Promise<void> {
		await this.req("DELETE", `/v1/devices/${encodeURIComponent(id)}`);
	}

	async keyring(): Promise<{ version: number; data: string } | null> {
		return (await this.req<{ keyring: { version: number; data: string } | null }>("GET", "/v1/keyring")).body.keyring;
	}

	/** Compare-and-swap; false when someone else changed it first. */
	async putKeyring(data: string, expectedVersion: number): Promise<boolean> {
		const { status } = await this.req("PUT", "/v1/keyring", { data, expectedVersion }, [200, 409]);
		return status === 200;
	}

	async putRecords(writes: RelayWrite[]): Promise<RelayWriteResult[]> {
		return (await this.req<{ results: RelayWriteResult[] }>("POST", "/v1/records", { writes })).body.results;
	}

	async record(id: string): Promise<RelayRecord | null> {
		const { status, body } = await this.req<{ record: RelayRecord }>("GET", `/v1/records/${encodeURIComponent(id)}`, undefined, [200, 404]);
		return status === 200 ? body.record : null;
	}

	async changes(since: number, limit = 200): Promise<{ records: RelayRecord[]; cursor: number; more: boolean; leases: RelayLease[]; seq: number }> {
		return (await this.req<{ records: RelayRecord[]; cursor: number; more: boolean; leases: RelayLease[]; seq: number }>("GET", `/v1/changes?since=${since}&limit=${limit}`)).body;
	}

	async hasBlob(id: string): Promise<boolean> {
		let res: Response;
		try {
			res = await this.fetcher(new URL(`/v1/blobs/${encodeURIComponent(id)}`, this.url), { method: "HEAD", headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(60_000) });
		} catch (err) {
			throw new OfflineError(`Can't reach the sync relay (${(err as Error).message})`);
		}
		if (res.status === 401) throw new SignedOutError("This device was signed out of sync.");
		return res.status === 200;
	}

	async putBlob(id: string, sealed: string): Promise<void> {
		let res: Response;
		try {
			res = await this.fetcher(new URL(`/v1/blobs/${encodeURIComponent(id)}`, this.url), { method: "PUT", headers: { authorization: `Bearer ${this.token}`, "content-type": "text/plain" }, body: sealed, signal: AbortSignal.timeout(10 * 60_000) });
		} catch (err) {
			throw new OfflineError(`Can't reach the sync relay (${(err as Error).message})`);
		}
		if (res.status === 401) throw new SignedOutError("This device was signed out of sync.");
		if (!res.ok) throw new RelayError(res.status, `couldn't upload a file (${res.status})`);
	}

	async getBlob(id: string): Promise<string | null> {
		let res: Response;
		try {
			res = await this.fetcher(new URL(`/v1/blobs/${encodeURIComponent(id)}`, this.url), { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(10 * 60_000) });
		} catch (err) {
			throw new OfflineError(`Can't reach the sync relay (${(err as Error).message})`);
		}
		if (res.status === 401) throw new SignedOutError("This device was signed out of sync.");
		if (res.status === 404) return null;
		if (!res.ok) throw new RelayError(res.status, `couldn't download a file (${res.status})`);
		return res.text();
	}

	/** True when this device now holds the lease (false: another device does). */
	async putLease(id: string, ttlMs: number): Promise<boolean> {
		const { status } = await this.req("PUT", `/v1/leases/${encodeURIComponent(id)}`, { ttlMs }, [200, 409]);
		return status === 200;
	}

	async deleteLease(id: string): Promise<void> {
		await this.req("DELETE", `/v1/leases/${encodeURIComponent(id)}`);
	}

	/**
	 * Live change notifications. Calls `onChange` when the relay reports a
	 * write; reconnects with backoff until `close()`. The token rides as a
	 * WebSocket subprotocol (browsers' WebSocket can't send headers).
	 */
	listen(onChange: (seq: number, by?: string) => void, onState?: (connected: boolean) => void): { close(): void } {
		let socket: WebSocket | null = null;
		let closed = false;
		let attempt = 0;
		let ping: ReturnType<typeof setInterval> | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const url = this.url.replace(/^http/, "ws").replace(/\/$/, "") + "/v1/notify";
		const connect = () => {
			if (closed || typeof WebSocket === "undefined") return;
			try {
				socket = new WebSocket(url, ["lh-sync", `bearer.${this.token}`]);
			} catch {
				schedule();
				return;
			}
			socket.onopen = () => {
				attempt = 0;
				onState?.(true);
				ping = setInterval(() => socket?.readyState === 1 && socket.send("ping"), 30_000);
			};
			socket.onmessage = (event) => {
				try {
					const message = JSON.parse(String(event.data)) as { type?: string; seq?: number; by?: string };
					if (typeof message.seq === "number") onChange(message.seq, typeof message.by === "string" ? message.by : undefined);
				} catch {
					// Ignore malformed frames.
				}
			};
			socket.onclose = () => {
				clearInterval(ping);
				onState?.(false);
				schedule();
			};
			socket.onerror = () => {
				// onclose follows.
			};
		};
		const schedule = () => {
			if (closed) return;
			const delay = Math.min(60_000, 1_000 * 2 ** attempt++) + Math.random() * 1_000;
			retry = setTimeout(connect, delay);
		};
		connect();
		return {
			close() {
				closed = true;
				clearInterval(ping);
				clearTimeout(retry);
				try {
					socket?.close();
				} catch {
					// Already closed.
				}
			},
		};
	}
}
