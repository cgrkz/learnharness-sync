# LearnHarness for Android

The Android app runs **the same LearnHarness server the Mac app runs**, on the phone. It follows the Electron shell's design:

| Mac app (Electron) | Android app |
|---|---|
| `electron/main.cjs` spawns `.next/standalone/server.js` with Electron's Node 24 (`ELECTRON_RUN_AS_NODE`) | `ServerService` spawns the same `server.js` with **Node 24 built for Android** (`lib/arm64-v8a/libnode.so`) |
| Server bound to `127.0.0.1:<port>`, data in `~/Library/Application Support/LearnHarness/data` | Server bound to `127.0.0.1:47913`, data in the app's private `files/data` |
| `LH_DESKTOP_API_SECRET` sent as the `x-learnharness-desktop` header by the window | Same secret, set by the shell as an HttpOnly `SameSite=Strict` cookie (a WebView can't add headers to page fetches). The server accepts it only when `LH_ANDROID=1` |
| `BrowserWindow` + `preload.cjs` (`window.lh`) | `MainActivity` WebView + `assets/lh-android.js` (`window.lh`), injected only into the server's own origin |
| `getPathForFile` → attach files by path | Picked files resolve to real paths. Shared-storage files keep their own path when **All files access** is on; everything else is copied to `files/home/Attachments/<date>/` |
| `chooseAttachmentFolder` → native folder dialog | System folder picker → `/storage/emulated/0/...` path (asks for All files access first) |
| Demo verification in a hidden Chromium over CDP (puppeteer) | `RenderService`: a loopback endpoint with a per-launch secret that runs the demo in an isolated, bridge-free WebView (`LH_ANDROID_RENDER_URL`) |
| PDF/SVG rendering with pdfjs + Skia, resvg | Same code, with the `@napi-rs/canvas-android-arm64` and `@resvg/resvg-js-android-arm64` native modules |
| Claude Code provider runs the `claude` CLI you installed | **Settings → Providers → Claude Code → Install** downloads Anthropic's official Linux ARM64 build (`@anthropic-ai/claude-code-linux-arm64-musl`) from the npm registry and checks the registry's SHA-512. Android won't execute a downloaded file, so it runs through musl's dynamic loader (`lib/arm64-v8a/libldmusl.so`, built from musl's source by `build-musl/build.sh`). Its HTTPS goes through a password-protected CONNECT proxy on 127.0.0.1 (`LoopbackProxy`), because Android has no `/etc/resolv.conf`. **Sign in** runs `claude auth login` and opens the sign-in page in your browser |
| `electron-updater`: checks GitHub Releases at startup and every 24 h, downloads in the background, **Restart** installs | `Updater`: the same schedule, the same Settings → Updates states and banner, from the same GitHub Releases (`latest-android.yml`, written by `scripts/make-update-feed.sh`). The APK is checked (SHA-512, package name, signing key, newer versionCode), then installed with Android's package installer, which asks you to confirm |
| Startup announcements (`electron/startup-messages.cjs`): the newest undismissed message from `learnharness.ai/startup-messages.json`, offered once in the first 3 s of a launch, dismissals kept in the profile | `StartupMessages`: the same feed and selection rules, through the same page dialog (`takeStartupMessage` / `dismissStartupMessage`). The window runs 5 s from the page load, because a phone shows the page about 2 s later. Your first touch or leaving the app cancels a pending offer, and dismissals live in the app's private files |
| App stays resident after the window closes | A foreground service ("LearnHarness · Running" notification) keeps lessons and background jobs going when you switch apps. **Quit** in the notification, or swiping the app away, stops it |

## Verified on a Pixel 6 (Android 17), 2026-11-23

All checks used OpenCode Go with `deepseek-v4.1-flash` for every model tier.

- First launch unpacks the server (about 60 MB); later launches start in about 3 s. At idle, both processes use 0% CPU.
- Prober → Teacher flow:
  - questions, grading ("CORRECT"), probe assessment, plan graph, teaching with KaTeX math and code blocks, the "Check your understanding" dock;
  - a turn keeps running after you leave the app;
  - sessions survive a force-stop.
- **Demo builder:** the generated interactive demo is verified in the WebView render service (`run_demo` PASSED) and shown in the sandboxed iframe.
- **Attachments:**
  - The paperclip → system picker → the file becomes a path chip, and the tutor's `read` tool opened it.
  - Sharing a file from the Files app lands it in a new lesson's composer.
  - "Extract files…" imports the file and builds the knowledge graph.
- **Native modules:** Skia canvas, resvg and pdfjs all load under the phone's Node.
- **Phone UI:**
  - The sidebar is a drawer, and Settings is full-screen with tabs.
  - The graph header fits the screen, and the plan view pinch-zooms.
  - The status bar follows light/dark themes.
  - Back closes dialogs, then the drawer, then goes back one page.
- **Security:** without the shell's cookie, every page and API route returns 403 to other apps on the phone. Static assets stay public.
- **Battery:** the wake lock is held only while a turn or job is running in the background.

## Test helpers (debug builds)

- `scripts/seed-test-data.sh` writes `auth.json` (the `opencode_key` from `.env`) and DeepSeek-Flash-only settings into the app via `run-as`.
- `node scripts/device-cdp.mjs eval|click|clicktext|shot|url` drives the app's WebView over DevTools (`adb forward`).
- `scripts/tap-text.sh "<label>"` taps a native Android view (pickers, share sheet) by its text.
- `scripts/dictation-standin.mjs` is a local stand-in for Deepgram's streaming API that transcribes with a local Whisper model (Transformers.js). `node scripts/device-cdp.mjs evalfile scripts/dictation-inject.js` points the page's Deepgram connection at it (`adb reverse tcp:18765 tcp:18765`), and `__lhUseSample(true)` feeds a recording in as the microphone.
- To test updates, build with `-PlhUpdateFeed=http://127.0.0.1:18766`, serve a newer APK and its `latest-android.yml` on that port, and `adb reverse tcp:18766 tcp:18766`.

## Same as the Mac, with phone-specific mechanics

- **ChatGPT, GitHub Copilot and Grok sign-in.** On the Mac these run in Electron's main process. On the phone the server owns them (the same code LearnHarness uses in browser mode), and the shell opens the provider page in your browser. ChatGPT's OAuth callback returns to the app's local server on the same phone. Copilot shows a device code.
  - Verified: ChatGPT opens "Use ChatGPT to sign in to LearnHarness". Copilot asks for an Enterprise domain, then shows a device code and opens GitHub Device Activation. Finishing sign-in is yours to do.
- **Attaching a folder.**
  - With "All files access" (Android settings → Apps → LearnHarness), the tutor reads the folder in place, exactly like the Mac.
  - Without it, the folder you pick is copied (up to 2,000 files / 200 MB) into the app's Attachments folder, and that copy is attached.
  - Verified: the tutor ran `ls` / `find` / `read` on a copied folder with a subfolder.
- **Dictation.**
  - Tapping Dictate asks Android for the microphone, then streams to Deepgram like the Mac.
  - Verified: Android's microphone prompt appears, audio capture starts, and without a key it shows the same "Dictation needs a Deepgram key" message as the Mac.
  - Transcription itself needs a Deepgram key (Settings → Providers).
  - Verified on 2026-11-25 with a local stand-in for Deepgram (`scripts/dictation-standin.mjs`, Whisper base.en). The phone's WebView streamed a recorded sentence as 16 kHz linear16 over Deepgram's protocol, and "The mitochondria is the powerhouse of the cell." appeared in the composer, the same result as the Mac app.
- **Claude Code.** Settings → Providers → Claude Code → **Install Claude Code**, then **Sign in**; then pick a Claude Code model, as on the Mac.
  - Verified on 2026-11-25:
    - Install downloaded Claude Code 2.1.332 (176 MB) from npm and checked it against the registry's checksum.
    - The server's version check ran it on the phone: "Version 2.1.332 · meets minimum".
    - The account line reads "Not signed in".
    - **Sign in** ran `claude auth login` through the app's proxy and opened claude.ai's sign-in page in the default browser, with the code dialog over the app. **Cancel** stopped it.
    - Finishing sign-in is yours to do.
- **Auto-update.** Verified on 2026-11-25 with a local test feed:
  - The app found a newer build at startup, downloaded it and checked it.
  - The home screen showed "LearnHarness 0.7.0-android.2 is ready — restart to finish installing.", and Settings → General showed the same.
  - **Restart** opened Android's "Install unknown apps" page for LearnHarness. That switch was left off on the phone.
  - The rest of the flow, verified on 2026-12-09 on an Android 16 emulator (a test device, so the switch could be turned on there):
    - Build A (versionCode 2) found build B (versionCode 3) on a local feed. It downloaded and verified B and showed the ready banner.
    - **Restart** opened "Install unknown apps". With that allowed, **Restart** committed a package-installer session, and Android asked "Do you want to update this app?".
    - **Update** installed B. The app posted "LearnHarness updated: Version 0.7.0-android.3-test is installed. Tap to open.", and the updated app started.
  - That test found two problems, both fixed:
    - **Startup hang:** the first start after an update can be slow, and the app's server check gave up after 2 minutes, leaving it on "Starting the tutor…". It now keeps checking while the server process is alive (15 s per probe), showing "Still starting the tutor…" after a minute.
    - **Feed script:** `scripts/make-update-feed.sh` sometimes exited silently (`head` under `pipefail`).
  - On phones, the update banner now sits under the header instead of over the composer. This is a rule in `assets/lh-android.js`.
  - With the real GitHub feed (no Android build published yet), Settings → General shows "No newer version was found at the last check." and the app's own version.
- **Web research and PDF reading** are the same server code.
  - Side by side on 2026-11-23, all on DeepSeek V4.1 Flash with Exa search:

    | Task | Mac | Phone |
    |---|---|---|
    | Wikipedia research | Peterson 1957 | Peterson 1957 |
    | Exa web search | Yao & Yao 1976 / Perl–Itai–Avni 1978, 22 steps | Same answer, 25 steps |
    | PDF reader | Found the phrase, 3 steps | Found the phrase, 3 steps |

## Phone layout

Every screen was checked at the Pixel 6's 411 × 841 CSS-pixel viewport, on the phone and in the same layout on the Mac. The phone-only rules use Tailwind's `max-md` (under 768px), `.lh-android`, or touch media queries, so the Mac layout doesn't change.

- **Home:**
  - The node search is a button that expands across the top bar, so it no longer covers the folder filter.
  - The model name truncates instead of wrapping.
  - Dictate is a round mic button.
  - While the graph loads, the canvas stays blank instead of flashing "Start a session".
  - A saved graph view that shows none of the nodes on this screen is re-fitted.
- **Lessons:**
  - The title fits beside the Plan and phase chips, and nothing scrolls sideways.
  - Tables use tighter cells and slightly smaller type, so three-column comparisons fit the screen.
  - A table that still can't fit (a five- or six-column comparison) reads as cards: one per row, titled by its first cell, with each value under its column's label. Before this, its text columns were squeezed to a word per line, and rows grew about 450 px tall.
  - Code blocks use less padding.
  - The plan opens at a readable zoom at its top. Pinch out, or tap the fit button, for the whole plan.
  - The stats popover stays on screen.
  - The side question is a bottom sheet.
- **Settings:**
  - Rows wrap, with descriptions full width and switches kept on the right.
  - Themes show two per row, and colour overrides use one column.
  - The tab strip scrolls without a scrollbar track.
- **Chains:**
  - The count reads in full.
  - The Created column is hidden on phones.
- **Touch:**
  - No hover tooltips or ⌘-shortcut hints.
  - Menus (the model picker, provider list, fonts) don't raise the keyboard until you tap their search field.
  - A long-press on a session in the drawer opens its menu (Rename, Export, Delete). Android's WebView fires `contextmenu` on a real long-press.
  - Long-pressing a control doesn't select its text, and taps don't flash the WebView's grey highlight.
  - Sliders have taller touch targets.
- **Launcher icon:** an adaptive icon generated from the app's mark (`scripts/make-launcher-icon.py`), with a monochrome layer for themed icons.
- **Plan labels:** HTML entities in plan step titles (`&lt;`, `&ge;`) show as symbols on every platform.

Verified on the Pixel 6 (0.7.0-android.2), 2026-12-09:
- **Home:**
  - The graph shows its nodes; it was blank before because of a stale saved view.
  - Search expands with ✕ and fits above the keyboard.
  - The bottom row stays on one line.
- **Drawer:** the backdrop dims the page, and a long-press opens the session menu without selecting text.
- **Lesson:**
  - The header fits, nothing scrolls sideways, the 3-column table fits its column, and the stats popover stays on screen.
  - The plan opens readable, with `<` and `≥` instead of codes, and pans with a finger.
  - The quiz dock hides its keyboard hint, and the side question is an opaque bottom sheet above the keyboard.
- **Settings:** all eight tabs show nothing spilling out of its box or off the screen, and no tooltips.
- **Chains:** the count shows in full, without the Created column.
- **A new lesson on DeepSeek V4.1 Flash:**
  - It ran probe → plan → teach.
  - Its six-column comparison of bubble, merge and quicksort renders as cards.
- **Startup announcement:**
  - A fresh launch showed the feed's newest message ("0.8.0") in the same dialog as the Mac.
  - Close saved the dismissal, and the next launch offered nothing.
  - The page now has input focus as soon as it shows (`document.hasFocus()` was false until the first tap). Focusing it doesn't raise the keyboard.
- **Claude Code:**
  - Sign in opened claude.ai's sign-in page in the browser. Cancel stopped the CLI (exit 143) and showed "Sign-in cancelled."
  - The model picker lists Claude Code's Opus, Sonnet, Haiku and Fable, as on the Mac.
  - A lesson turn on Claude Code Haiku, while signed out, ran the CLI through the loader and showed "Something went wrong: not signed in" with Retry. The stats row showed "+ CLI" billing.
  - A real Claude answer still needs your sign-in.

## Sync with your Mac (this fork)

Lessons, the knowledge graph, files the tutor opened, and most settings sync between this phone and your own Mac build. They're end-to-end encrypted through a relay in your Cloudflare account. The design, decisions and code map are in `sync/DESIGN.md`.

- **Using it:** Settings → Sync → Sign in with Google, then enter your passphrase once. On the phone, **Wi-Fi only for big files** keeps files over 10 MB off mobile data.
- **Builds:** `scripts/build-release.sh <version> <versionCode>` builds the Mac app and both APKs. It bakes in the relay and Google client from `.env` (via `scripts/make-sync-config.mjs`) and signs with your release key from `android/keystore/`.
- **Testing sync on the phone:** `./gradlew assembleDebug -PlhSyncTest=true` builds "LH Sync Test", a debuggable copy that installs beside the real app.
  - It syncs through a relay on the Mac: run `npx wrangler dev --local --port 8787` in `sync/relay`, then `adb reverse tcp:8787 tcp:8787`.
  - Settings → Sync shows **Sign in (test relay)**.
  - `LH_PKG=com.learnharness.android.synctest node scripts/device-cdp.mjs cookie <file>` saves its session cookie, so the Mac can call its server through `adb forward`. The WebView itself can't be driven while the phone is locked.

## What needs you

- **Claude Code sign-in.** Install and **Sign in** are in Settings → Providers → Claude Code; finishing the sign-in with your Claude account is yours to do, as on the Mac.
- **Installing updates.** The first time you tap **Restart** for an update, Android asks you to allow LearnHarness to install apps ("Install unknown apps"). Android then asks you to confirm each update.
- **Dictation** needs a Deepgram key, as on the Mac.

## Building

Prerequisites: Android SDK + NDK r30, JDK 21, Node 24+ (for the server build), Python 3.9–3.14.

```bash
# 1. Node.js 24 for Android, from the official nodejs.org source (slow; low priority, 4 jobs)
build-node/build.sh configure

# 2. The server, with the Android patches (upstream/ is the LearnHarness checkout, branch "android")
cd upstream && npm ci && npm run plugins:setup && npm run build && node scripts/build-server.mjs && cd ..

# 3. musl's dynamic loader for Claude Code (from musl 1.2.6 source, checksum-verified; low priority, 4 jobs)
build-musl/build.sh

# 4. Payload: standalone server → assets/server.zip, Android native modules, stripped libnode.so, libldmusl.so
scripts/build-android-payload.sh

# 5. APK (-PlhVersionCode=<n> -PlhVersionName=<name> for a release; -PlhUpdateFeed=<url> to test updates)
cd android && ./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk

# 6. Update feed: upload the APK and latest-android.yml to the GitHub release
scripts/make-update-feed.sh dist/LearnHarness-<version>-android.apk
```

`build-node/build.sh` builds Node with the NDK on a macOS host. Node's `android-configure` only really supports Linux hosts, so the source tree carries a few local fixes:
- Host tools are built with Apple clang through `build-node/hostwrap/`, which filters GNU-only linker flags and builds regular static archives.
- V8 and libuv use their Darwin sources for the host toolset.
- zlib links the NDK `cpu-features` helper.
- The Makefile regeneration rule uses `-f make-android`.

The build output lives in `out.noindex/` so Spotlight doesn't index it.

## License

LearnHarness is AGPL-3.0. This port modifies it (see `git diff main...android` in `upstream/`), so the app and its changes are AGPL-3.0 as well. If you distribute the APK, you must also offer its source.
