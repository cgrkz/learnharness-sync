/**
 * Sign in with Google: verify an ID token (a JWT signed by Google) without
 * any library — RS256 against Google's published keys, then the claims:
 * issuer, audience (one of the owner's OAuth client IDs), expiry, and a
 * verified email that must be the owner's.
 */

export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const CLOCK_SKEW_S = 120;

export interface GoogleIdentity {
	email: string;
	subject: string;
	audience: string;
}

export interface VerifyOptions {
	/** OAuth client IDs whose tokens are accepted (web, desktop, …). */
	audiences: string[];
	/** The one Google account allowed to sign in (case-insensitive). */
	ownerEmail: string;
	/** Fetches the JWKS JSON (injectable for tests). */
	fetchKeys?: () => Promise<{ keys: JsonWebKey[] }>;
	now?: () => number;
}

type Jwk = JsonWebKey & { kid?: string };

let cachedKeys: { keys: Jwk[]; until: number } | null = null;

async function defaultFetchKeys(): Promise<{ keys: Jwk[] }> {
	if (cachedKeys && cachedKeys.until > Date.now()) return { keys: cachedKeys.keys };
	const res = await fetch(GOOGLE_JWKS_URL);
	if (!res.ok) throw new Error(`Google keys unavailable (${res.status})`);
	const body = (await res.json()) as { keys: Jwk[] };
	const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 3600);
	cachedKeys = { keys: body.keys, until: Date.now() + Math.min(maxAge, 6 * 3600) * 1000 };
	return body;
}

function b64urlBytes(part: string): Uint8Array<ArrayBuffer> {
	const pad = part.length % 4 === 0 ? "" : "=".repeat(4 - (part.length % 4));
	const bin = atob(part.replace(/-/g, "+").replace(/_/g, "/") + pad);
	const out = new Uint8Array(new ArrayBuffer(bin.length));
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function b64urlJson(part: string): Record<string, unknown> {
	return JSON.parse(new TextDecoder().decode(b64urlBytes(part))) as Record<string, unknown>;
}

export class SignInError extends Error {}

export async function verifyGoogleIdToken(idToken: string, options: VerifyOptions): Promise<GoogleIdentity> {
	if (typeof idToken !== "string" || idToken.length > 8192) throw new SignInError("malformed token");
	const parts = idToken.split(".");
	if (parts.length !== 3) throw new SignInError("malformed token");
	const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
	let header: Record<string, unknown>;
	let claims: Record<string, unknown>;
	try {
		header = b64urlJson(headerPart);
		claims = b64urlJson(payloadPart);
	} catch {
		throw new SignInError("malformed token");
	}
	if (header.alg !== "RS256" || typeof header.kid !== "string") throw new SignInError("unsupported token");

	const { keys } = await (options.fetchKeys ?? defaultFetchKeys)();
	const jwk = (keys as Jwk[]).find((k) => k.kid === header.kid);
	if (!jwk) throw new SignInError("unknown signing key");
	const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
	const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
	const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(signaturePart), signed);
	if (!valid) throw new SignInError("bad signature");

	const nowS = Math.floor((options.now ?? Date.now)() / 1000);
	if (!ISSUERS.has(String(claims.iss))) throw new SignInError("wrong issuer");
	const audience = String(claims.aud);
	if (!options.audiences.includes(audience)) throw new SignInError("token is for another app");
	if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < nowS) throw new SignInError("token expired");
	if (typeof claims.iat === "number" && claims.iat - CLOCK_SKEW_S > nowS) throw new SignInError("token from the future");
	if (claims.email_verified !== true) throw new SignInError("email not verified");
	const email = String(claims.email ?? "").toLowerCase();
	if (!email || email !== options.ownerEmail.trim().toLowerCase()) throw new SignInError("this Google account isn't allowed");
	return { email, subject: String(claims.sub), audience };
}
