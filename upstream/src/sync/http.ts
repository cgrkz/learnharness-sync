/** Shared JSON helpers for the /api/sync routes. */
import { WrongPassphraseError } from "./crypto.ts";
import { OfflineError, RelayError, SignedOutError } from "./relay-client.ts";

export function ok(body: unknown): Response {
	return Response.json(body, { headers: { "cache-control": "no-store" } });
}

/** User-facing failures keep their message; anything else is logged. */
export function failure(err: unknown): Response {
	const message = err instanceof Error ? err.message : String(err);
	if (err instanceof WrongPassphraseError) return Response.json({ error: message }, { status: 400 });
	if (err instanceof OfflineError) return Response.json({ error: "Can't reach the sync relay. Check your connection." }, { status: 503 });
	if (err instanceof SignedOutError) return Response.json({ error: message }, { status: 401 });
	if (err instanceof RelayError) return Response.json({ error: message }, { status: err.status >= 500 ? 502 : 400 });
	if (/passphrase|Sign in|isn't set up|is off|at least 8/i.test(message)) return Response.json({ error: message }, { status: 400 });
	console.error("[sync api]", err);
	return Response.json({ error: "Sync failed. Try again." }, { status: 500 });
}

export async function jsonBody(request: Request): Promise<Record<string, unknown>> {
	try {
		const body = (await request.json()) as unknown;
		return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}
