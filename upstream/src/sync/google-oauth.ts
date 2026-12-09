/**
 * Sign in with Google for sync: the installed-app flow (PKCE + a loopback
 * redirect), the same on the Mac and on the phone. A one-off HTTP listener
 * on a random 127.0.0.1 port receives the browser's redirect, exchanges the
 * code for an ID token and hands it to the caller (which registers this
 * device with the relay). Only basic sign-in scopes: openid, email, profile.
 */
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";

export interface GoogleClient {
	clientId: string;
	/** Google issues one to Desktop clients; it isn't secret, but it's required. */
	clientSecret?: string;
}

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TIMEOUT_MS = 10 * 60 * 1000;

const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><body style="font:16px/1.5 system-ui,sans-serif;background:#141414;color:#ededed;display:grid;place-items:center;min-height:90vh;margin:0">
<div style="max-width:28rem;padding:1.5rem;text-align:center"><h1 style="font-size:1.25rem">${title}</h1><p style="color:#a3a3a3">${body}</p></div></body>`;

export interface PendingSignIn {
	authUrl: string;
	/** Settles when the browser came back (or the attempt timed out). */
	done: Promise<void>;
	cancel(): void;
}

export async function startGoogleSignIn(
	client: GoogleClient,
	onIdToken: (idToken: string) => Promise<void>,
	fetcher: typeof fetch = fetch,
): Promise<PendingSignIn> {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const state = randomBytes(16).toString("base64url");
	let finish!: () => void;
	const done = new Promise<void>((resolve) => (finish = resolve));
	let settled = false;

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		// Google's documented Desktop-client redirect is the bare loopback
		// origin (http://127.0.0.1:<port>), so the answer arrives at "/".
		if (url.pathname !== "/" || (!url.searchParams.has("code") && !url.searchParams.has("error"))) {
			res.writeHead(404).end();
			return;
		}
		const reply = (status: number, title: string, body: string) => {
			res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page(title, body));
		};
		if (settled || url.searchParams.get("state") !== state) {
			reply(400, "Sign-in expired", "Start signing in again from LearnHarness.");
			return;
		}
		settled = true;
		try {
			if (url.searchParams.get("error")) {
				reply(200, "Sign-in cancelled", "You can close this tab and return to LearnHarness.");
				return;
			}
			const code = url.searchParams.get("code") ?? "";
			const body = new URLSearchParams({
				code, client_id: client.clientId, code_verifier: verifier, grant_type: "authorization_code",
				redirect_uri: redirectUri, ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
			});
			const tokenRes = await fetcher(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(30_000) });
			const tokens = (await tokenRes.json()) as { id_token?: string; error_description?: string; error?: string };
			if (!tokenRes.ok || !tokens.id_token) throw new Error(tokens.error_description ?? tokens.error ?? `Google answered ${tokenRes.status}`);
			await onIdToken(tokens.id_token);
			reply(200, "Signed in to LearnHarness sync", "Return to LearnHarness to enter your sync passphrase. You can close this tab.");
		} catch (err) {
			console.error("[sync] Google sign-in failed:", (err as Error).message);
			reply(500, "Sign-in didn't finish", `${String((err as Error).message).replace(/[<>&]/g, "")}. Return to LearnHarness and try again.`);
		} finally {
			setTimeout(() => server.close(), 1_000);
			finish();
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const port = (server.address() as { port: number }).port;
	const redirectUri = `http://127.0.0.1:${port}`;
	const timer = setTimeout(() => {
		settled = true;
		server.close();
		finish();
	}, TIMEOUT_MS);
	done.then(() => clearTimeout(timer));

	const params = new URLSearchParams({
		client_id: client.clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid email profile",
		code_challenge: challenge, code_challenge_method: "S256", state, prompt: "select_account",
	});
	return {
		authUrl: `${AUTH_URL}?${params}`,
		done,
		cancel() {
			settled = true;
			server.close();
			finish();
		},
	};
}
