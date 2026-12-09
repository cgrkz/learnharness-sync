import assert from "node:assert/strict";
import test from "node:test";
import { startGoogleSignIn } from "../src/sync/google-oauth.ts";

test("Google sign-in: PKCE + loopback redirect, the code becomes an ID token, the state must match", async () => {
	let tokenRequest: URLSearchParams | null = null;
	const fakeGoogle = (async (_url: RequestInfo | URL, init?: RequestInit) => {
		tokenRequest = new URLSearchParams(String(init?.body));
		return Response.json({ id_token: "header.payload.signature" });
	}) as typeof fetch;
	const received: string[] = [];
	const pending = await startGoogleSignIn({ clientId: "desktop-client", clientSecret: "not-secret" }, async (idToken) => { received.push(idToken); }, fakeGoogle);
	const auth = new URL(pending.authUrl);
	assert.equal(auth.origin + auth.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
	assert.equal(auth.searchParams.get("scope"), "openid email profile");
	assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
	const redirect = auth.searchParams.get("redirect_uri")!;
	assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+$/);
	const state = auth.searchParams.get("state")!;

	const wrong = await fetch(`${redirect}/?code=abc&state=not-the-state`);
	assert.equal(wrong.status, 400);
	const ok = await fetch(`${redirect}/?code=the-code&state=${state}`);
	assert.equal(ok.status, 200);
	assert.match(await ok.text(), /Signed in/);
	await pending.done;
	assert.deepEqual(received, ["header.payload.signature"]);
	assert.equal(tokenRequest!.get("code"), "the-code");
	assert.equal(tokenRequest!.get("redirect_uri"), redirect, "the token request repeats the exact redirect");
	assert.ok((tokenRequest!.get("code_verifier") ?? "").length >= 43, "PKCE verifier sent");
	assert.equal(tokenRequest!.get("client_id"), "desktop-client");
});
