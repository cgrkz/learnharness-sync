import { NextResponse, type NextRequest } from "next/server";
import { apiRequestRefusal, desktopAPIAuthorized } from "./src/server/desktop-access.ts";

/** Protects API methods, including SSE and spending/settings routes. The one
 * streamed document route enforces the identical all-method request policy
 * inside its handler, avoiding Next's silently truncated Proxy body clone.
 * No public callback or worker bypass: legitimate self-HTTP still needs the capability.
 *
 * Android shell (LH_ANDROID=1): pages are server-rendered with session content,
 * and on a phone every other app can reach 127.0.0.1 as a DIFFERENT user. So
 * there the per-launch capability (the shell's HttpOnly cookie) is required for
 * pages too, not only /api. Static build assets stay public. Desktop and
 * browser-only modes are unchanged. */
export function proxy(request: NextRequest) {
	const path = request.nextUrl.pathname;
	if (path !== "/api" && !path.startsWith("/api/")) {
		if (process.env.LH_ANDROID !== "1" || desktopAPIAuthorized(request.headers)) return NextResponse.next();
		return new NextResponse("LearnHarness is only available inside its app.", {
			status: 403,
			headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
		});
	}
	const refusal = apiRequestRefusal(request);
	if (refusal) {
		return NextResponse.json(
			{ error: refusal },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	return NextResponse.next();
}

export const config = {
	// Keep /api itself covered; exempt only the exact streamed endpoint, not
	// the documents subtree or other plugin routes. Must remain static literals.
	// The last entry (pages, for the Android shell) skips build assets and
	// public files with static extensions.
	matcher: [
		"/api",
		"/api/((?!plugins/[^/]+/documents/markdown/?$).*)",
		"/((?!api/|api$|_next/static/|_next/image|favicon\\.ico|.*\\.(?:js|css|map|png|jpg|jpeg|gif|svg|ico|webp|woff|woff2|ttf|otf|wasm)$).*)",
	],
};
