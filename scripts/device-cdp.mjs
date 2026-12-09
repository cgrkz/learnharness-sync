#!/usr/bin/env node
// Drive the LearnHarness WebView on a USB-connected phone over the Chrome
// DevTools Protocol (the app enables WebView debugging).
//
//   node scripts/device-cdp.mjs eval '<js expression>'   → prints the JSON result
//   node scripts/device-cdp.mjs evalfile script.js       → same, for a file
//   node scripts/device-cdp.mjs shot out.png             → screenshot of the page
//   node scripts/device-cdp.mjs url                      → current page URL
//   node scripts/device-cdp.mjs cookie <file>            → save the session cookie (0600)
//   LH_PKG=<package> picks another build (e.g. the .synctest copy)
//
// Uses puppeteer-core from upstream/node_modules (already installed).
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "upstream", "package.json"));
const puppeteer = require("puppeteer-core");
const PKG = process.env.LH_PKG ?? "com.learnharness.android";
const PORT = 9333;

function adb(...args) {
	return execFileSync("adb", args, { encoding: "utf8" }).trim();
}

const pid = adb("shell", "pidof", PKG).split(/\s+/)[0];
if (!pid) throw new Error("LearnHarness is not running on the phone");
const sockets = adb("shell", "cat", "/proc/net/unix");
const socket = sockets.split("\n").map((l) => l.trim().split(/\s+/).pop()).find((s) => s === `@webview_devtools_remote_${pid}`);
if (!socket) throw new Error(`no devtools socket for pid ${pid}`);
adb("forward", `tcp:${PORT}`, `localabstract:${socket.slice(1)}`);

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
const page = targets.find((t) => t.type === "page" && /^http:\/\/127\.0\.0\.1:\d+/.test(t.url));
if (!page) throw new Error(`app page not found: ${JSON.stringify(targets.map((t) => t.url))}`);

const browser = await puppeteer.connect({ browserWSEndpoint: version.webSocketDebuggerUrl, defaultViewport: null });
try {
	const pages = await browser.pages();
	const target = pages.find((p) => p.url() === page.url) ?? pages[0];
	const [cmd, arg] = process.argv.slice(2);
	if (cmd === "eval" || cmd === "evalfile") {
		const src = cmd === "evalfile" ? (await import("node:fs")).readFileSync(arg, "utf8") : arg;
		const value = await target.evaluate((code) => Promise.resolve((0, eval)(code)).then((v) => JSON.stringify(v ?? null)), src);
		console.log(value);
	} else if (cmd === "click") {
		// Trusted input (counts as a user gesture, e.g. for file choosers).
		await target.click(arg);
		console.log("clicked", arg);
	} else if (cmd === "clicktext") {
		const handle = await target.evaluateHandle((text) => [...document.querySelectorAll("button,[role=menuitem],a")].find((el) => el.innerText.trim() === text) ?? null, arg);
		const el = handle.asElement();
		if (!el) throw new Error(`no element with text ${arg}`);
		await el.click();
		console.log("clicked", arg);
	} else if (cmd === "cookie") {
		// Saves the page's session cookie (mode 0600) so a Mac-side client can
		// call the phone server through `adb forward` (test builds only).
		const session = await target.createCDPSession();
		const { cookies } = await session.send("Network.getCookies", { urls: [page.url] });
		(await import("node:fs")).writeFileSync(arg, cookies.map((c) => `${c.name}=${c.value}`).join("; "), { mode: 0o600 });
		console.log("saved cookies:", cookies.map((c) => c.name).join(", "), "for", page.url);
	} else if (cmd === "shot") {
		await target.screenshot({ path: arg ?? "device.png" });
		console.log(arg ?? "device.png");
	} else {
		console.log(target.url());
	}
} finally {
	browser.disconnect();
}
