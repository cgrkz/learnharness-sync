/**
 * The relay's HTTP API (v1), independent of Cloudflare so Node tests can
 * drive it. The Durable Object (worker.ts) owns the WebSocket side and
 * passes `notify` so every accepted write pings the other devices.
 */
import { type Device, type RecordWrite, Vault, VaultError } from "./core.ts";
import { SignInError, verifyGoogleIdToken, type VerifyOptions } from "./google.ts";

export interface RelayEnv {
	/** The only Google account allowed (e.g. you@gmail.com). */
	OWNER_EMAIL?: string;
	/** Comma-separated OAuth client IDs whose ID tokens are accepted. */
	GOOGLE_CLIENT_IDS?: string;
	/** Local development only: lets tests register devices without Google. */
	DEV_AUTH_SECRET?: string;
}

export interface RelayDeps {
	vault: Vault;
	env: RelayEnv;
	/** Pings the devices; `by` is the device that caused it (lease changes don't move `seq`). */
	notify: (seq: number, by?: string) => void;
	/** Injectable for tests (fake Google keys). */
	googleKeys?: VerifyOptions["fetchKeys"];
}

const MAX_BODY_CHARS = 90 * 1024 * 1024;

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
	const text = await request.text();
	if (text.length > MAX_BODY_CHARS) throw new VaultError(413, "request too large");
	try {
		const value = JSON.parse(text) as unknown;
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
		return value as Record<string, unknown>;
	} catch {
		throw new VaultError(400, "invalid JSON");
	}
}

function deviceFields(body: Record<string, unknown>): { name: string; platform: string } {
	const device = (body.device ?? {}) as Record<string, unknown>;
	return { name: String(device.name ?? "Device"), platform: String(device.platform ?? "unknown") };
}

export function bearer(request: Request): string | null {
	const header = request.headers.get("authorization") ?? "";
	const match = /^Bearer\s+(\S+)$/i.exec(header);
	if (match) return match[1]!;
	// WebSockets can't send headers: the token rides as a subprotocol.
	const protocols = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
	const offered = protocols.find((p) => p.startsWith("bearer."));
	return offered ? offered.slice("bearer.".length) : null;
}

/** Constant-time string comparison for the dev secret. */
function sameSecret(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

export async function handle(request: Request, deps: RelayDeps): Promise<Response> {
	const { vault, env } = deps;
	const url = new URL(request.url);
	const path = url.pathname.replace(/\/+$/, "");
	const method = request.method;
	try {
		if (path === "/v1/health" && method === "GET") return json(200, { ok: true });

		if (path === "/v1/auth/google" && method === "POST") {
			const body = await readJson(request);
			const audiences = (env.GOOGLE_CLIENT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
			if (!env.OWNER_EMAIL || audiences.length === 0) return json(503, { error: "relay not configured for Google sign-in" });
			const identity = await verifyGoogleIdToken(String(body.idToken ?? ""), { audiences, ownerEmail: env.OWNER_EMAIL, fetchKeys: deps.googleKeys });
			const { name, platform } = deviceFields(body);
			const { device, token } = vault.registerDevice(name, platform);
			return json(200, { device, token, email: identity.email });
		}

		if (path === "/v1/auth/dev" && method === "POST") {
			const secret = env.DEV_AUTH_SECRET ?? "";
			if (secret.length < 16) return json(404, { error: "not found" });
			const body = await readJson(request);
			if (!sameSecret(String(body.secret ?? ""), secret)) return json(401, { error: "wrong secret" });
			const { name, platform } = deviceFields(body);
			const { device, token } = vault.registerDevice(name, platform);
			return json(200, { device, token, email: "dev@localhost" });
		}

		const device: Device | null = vault.authenticate(bearer(request));
		if (!device) return json(401, { error: "sign in again" });

		if (path === "/v1/me" && method === "GET") return json(200, { device, seq: vault.currentSeq() });

		if (path === "/v1/devices" && method === "GET") return json(200, { devices: vault.listDevices(), current: device.id });
		const deviceMatch = /^\/v1\/devices\/(dev_[a-f0-9]{12})$/.exec(path);
		if (deviceMatch && method === "DELETE") {
			return vault.revokeDevice(deviceMatch[1]!) ? json(200, { ok: true }) : json(404, { error: "no such device" });
		}

		if (path === "/v1/keyring" && method === "GET") return json(200, { keyring: vault.getKeyring() });
		if (path === "/v1/keyring" && method === "PUT") {
			const body = await readJson(request);
			const result = vault.putKeyring(String(body.data ?? ""), Number(body.expectedVersion ?? -1));
			return result.ok ? json(200, { keyring: result.keyring }) : json(409, { current: result.current });
		}

		if (path === "/v1/records" && method === "POST") {
			const body = await readJson(request);
			const results = vault.putRecords(device.id, body.writes as RecordWrite[]);
			const accepted = results.filter((r) => r.ok);
			if (accepted.length) deps.notify(vault.currentSeq(), device.id);
			return json(200, { results });
		}

		const blobMatch = /^\/v1\/blobs\/([A-Za-z0-9_-]{16,64})$/.exec(path);
		if (blobMatch && method === "PUT") {
			const data = await request.text();
			if (data.length > MAX_BODY_CHARS) throw new VaultError(413, "file too large to sync");
			return json(200, vault.putBlob(blobMatch[1]!, data));
		}
		if (blobMatch && method === "HEAD") return new Response(null, { status: vault.hasBlob(blobMatch[1]!) ? 200 : 404 });
		if (blobMatch && method === "GET") {
			const data = vault.getBlob(blobMatch[1]!);
			return data === null ? json(404, { error: "no such file" }) : new Response(data, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
		}

		const recordMatch = /^\/v1\/records\/([A-Za-z0-9_-]{8,64})$/.exec(path);
		if (recordMatch && method === "GET") {
			const record = vault.getRecord(recordMatch[1]!);
			return record ? json(200, { record }) : json(404, { error: "no such record" });
		}

		if (path === "/v1/changes" && method === "GET") {
			const since = Number(url.searchParams.get("since") ?? 0);
			const limit = Number(url.searchParams.get("limit") ?? 200);
			const page = vault.changes(Number.isFinite(since) ? since : 0, Number.isFinite(limit) ? limit : 200);
			return json(200, { ...page, leases: vault.leases(), seq: vault.currentSeq() });
		}

		const leaseMatch = /^\/v1\/leases\/([A-Za-z0-9_-]{8,64})$/.exec(path);
		if (leaseMatch && method === "PUT") {
			const body = await readJson(request);
			const result = vault.putLease(leaseMatch[1]!, device.id, Number(body.ttlMs ?? 120_000));
			deps.notify(vault.currentSeq(), device.id);
			return result.ok ? json(200, { lease: result.lease }) : json(409, { lease: result.lease });
		}
		if (leaseMatch && method === "DELETE") {
			vault.deleteLease(leaseMatch[1]!, device.id);
			deps.notify(vault.currentSeq(), device.id);
			return json(200, { ok: true });
		}

		return json(404, { error: "not found" });
	} catch (err) {
		if (err instanceof VaultError) return json(err.status, { error: err.message });
		if (err instanceof SignInError) return json(401, { error: err.message });
		console.error("[relay]", err);
		return json(500, { error: "relay error" });
	}
}
