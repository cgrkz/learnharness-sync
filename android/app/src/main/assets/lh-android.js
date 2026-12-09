/*
 * LearnHarness Android shell bridge — the counterpart of electron/preload.cjs.
 * Injected at document start into the app's own origin only (never into
 * sandboxed demo iframes, whose origin is opaque). It talks to the Kotlin
 * shell through a WebMessageListener scoped to the same origin.
 *
 *   window.lh.platform               "android"
 *   window.lh.getPathForFile(file)   real on-device path of a file you just picked
 *   window.lh.chooseAttachmentFolder system folder picker → real path
 *   window.lh.setAppearance(a)       status/navigation bar colours follow the theme
 *   window.lh.expandWindow()         no-op (phones have no window to widen)
 *   window.lh.onUpdateStatus / getUpdateState / checkForUpdates / installUpdate
 *                                    auto-update (Updater.kt), like the Mac
 *   window.lh.takeStartupMessage / dismissStartupMessage
 *                                    startup announcements (StartupMessages.kt)
 */
(() => {
	if (window.lh || window.top !== window) return;
	const bridge = window.LHAndroidBridge;
	if (!bridge) return;

	// The update banner is a desktop corner card (fixed bottom-right). On a
	// phone that corner is the composer, so the card sits under the header
	// instead, across the screen.
	// A constructable sheet: no DOM node for React's hydration to trip on.
	try {
		const phoneChrome = new CSSStyleSheet();
		phoneChrome.replaceSync(`@media (max-width: 767px) {
			[data-testid="update-banner"] { top: 4rem; bottom: auto; left: 0.75rem; right: 0.75rem; }
		}`);
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, phoneChrome];
	} catch { /* older WebView: the banner keeps its corner */ }

	let seq = 0;
	const pending = new Map();
	bridge.onmessage = (event) => {
		let msg;
		try { msg = JSON.parse(event.data); } catch { return; }
		if (msg.type === "reply") {
			const waiter = pending.get(msg.id);
			if (!waiter) return;
			pending.delete(msg.id);
			if (msg.error) waiter.reject(new Error(msg.error));
			else waiter.resolve(msg.result ?? null);
		} else if (msg.type === "event") {
			window.dispatchEvent(new CustomEvent(msg.name, { detail: msg.detail ?? null }));
		}
	};
	const call = (op, args) => new Promise((resolve, reject) => {
		const id = ++seq;
		pending.set(id, { resolve, reject });
		bridge.postMessage(JSON.stringify({ id, op, args: args ?? null }));
	});

	// Downloads (Export as Markdown, a theme's JSON, a demo): a WebView ignores
	// <a download>. Read the file here (a server route or a blob) and hand it
	// to the shell, which saves it to the phone's Downloads folder.
	const saveDownload = async (a) => {
		try {
			const res = await fetch(a.href);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const blob = await res.blob();
			const header = res.headers.get("content-disposition") || "";
			const fromHeader = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1] ?? /filename="?([^";]+)"?/i.exec(header)?.[1];
			const raw = a.getAttribute("download") || (fromHeader ? decodeURIComponent(fromHeader) : "") || a.href.split(/[/?#]/).filter(Boolean).pop() || "download";
			const name = raw.replace(/[\\/:*?"<>|]/g, "_");
			const data = await new Promise((resolve, reject) => {
				const reader = new FileReader();
				reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
				reader.onerror = () => reject(reader.error);
				reader.readAsDataURL(blob);
			});
			await call("saveDownload", { name, mime: blob.type || "application/octet-stream", data });
		} catch (error) {
			call("toast", { text: `Couldn't save the file (${error && error.message ? error.message : error}).` }).catch(() => {});
		}
	};
	const nativeAnchorClick = HTMLAnchorElement.prototype.click;
	HTMLAnchorElement.prototype.click = function () {
		if (this.hasAttribute("download") && this.href) { void saveDownload(this); return; }
		return nativeAnchorClick.call(this);
	};
	document.addEventListener("click", (event) => {
		const a = event.target instanceof Element ? event.target.closest("a[download]") : null;
		if (!a || !a.href || event.defaultPrevented) return;
		event.preventDefault();
		void saveDownload(a);
	}, true);

	// Paths for the files in the most recent pick(s), filled by the shell right
	// before the <input type=file> change event fires.
	const picked = [];
	window.__lhAndroidPicked = (entries) => {
		for (const entry of entries) picked.push(entry);
		while (picked.length > 200) picked.shift();
	};

	window.lh = {
		platform: "android",
		getPathForFile(file) {
			let index = picked.findIndex((p) => p.name === file.name && p.size === file.size);
			if (index < 0) index = picked.findIndex((p) => p.name === file.name);
			if (index < 0) throw new Error("No on-device path for this file.");
			const [hit] = picked.splice(index, 1);
			return hit.path;
		},
		chooseAttachmentFolder: () => call("pickFolder"),
		setAppearance: (appearance) => { call("setAppearance", appearance).catch(() => {}); },
		expandWindow: () => {},
		openExternal: (url) => call("openExternal", { url }),
		// ChatGPT / Copilot / Grok sign-in: the server owns it (web transport);
		// the shell resolves the one-use action and opens the provider page in
		// the browser, like the desktop dev shell (electron/web-subscription-browser.cjs).
		subscriptionTransport: "web",
		openSubscriptionBrowser: (action) => call("openSubscription", { action }),
		// ChatGPT "Send link to another device": same one-use action, but the
		// link goes to Android's share sheet instead of this phone's browser.
		shareSubscriptionBrowser: (action) => call("shareSubscription", { action }),
		// Claude Code (ClaudeCode.kt): the phone has no terminal, so the shell
		// installs Anthropic's CLI and runs its sign-in.
		claudeCode: {
			install: () => call("claudeCodeInstall"),
			signIn: () => call("claudeCodeSignIn"),
			account: () => call("claudeCodeAccount"),
			onProgress(cb) {
				const listener = (event) => cb(event.detail);
				window.addEventListener("lh:claude-code-progress", listener);
				return () => window.removeEventListener("lh:claude-code-progress", listener);
			},
		},
		// Auto-update, same contract as electron/preload.cjs.
		onUpdateStatus(cb) {
			const listener = (event) => cb(event.detail);
			window.addEventListener("lh:update-status", listener);
			return () => window.removeEventListener("lh:update-status", listener);
		},
		// Startup announcements (electron/preload.cjs): one offer per launch.
		takeStartupMessage: () => call("startupMessageTake"),
		dismissStartupMessage: (id) => call("startupMessageDismiss", { id }),
		getUpdateState: () => call("updateGet"),
		checkForUpdates: () => call("updateCheck"),
		installUpdate: () => { call("updateInstall").catch(() => {}); },
	};

	/** System Back: close the topmost dialog/menu, then the drawer, else let the shell navigate. */
	window.__lhAndroidBack = () => {
		// Topmost first: an open dialog/menu (Escape, the desktop close key), then the drawer.
		// (Tooltips don't count; menus/listboxes/dialogs carry their roles.)
		const layer = document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]');
		if (layer) {
			const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document;
			target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }));
			return true;
		}
		const back = new CustomEvent("lh:android-back", { cancelable: true });
		window.dispatchEvent(back);
		return back.defaultPrevented;
	};

	/** Share sheet → text (a link, a passage) into the open composer. */
	window.__lhAndroidInsertText = (text) => {
		const editor = document.querySelector("[data-attachment-composer] [data-file-path-input]")
			?? document.querySelector("[data-file-path-input][data-file-path-default]")
			?? document.querySelector("[data-file-path-input]");
		if (!editor) return false;
		editor.focus();
		// The composer is contenteditable: insertText goes through its own
		// input handling, like typing.
		const done = document.execCommand("insertText", false, String(text));
		return done !== false;
	};

	/** Share sheet → paths into the open composer (or a new lesson). */
	window.__lhAndroidInsertPaths = (paths) => {
		const editor = document.querySelector("[data-attachment-composer] [data-file-path-input]")
			?? document.querySelector("[data-file-path-input][data-file-path-default]")
			?? document.querySelector("[data-file-path-input]");
		if (!editor) return false;
		editor.focus();
		editor.dispatchEvent(new CustomEvent("lh:insert-file-paths", { detail: paths }));
		return true;
	};
})();
