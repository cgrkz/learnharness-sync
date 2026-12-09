# LearnHarness sync

A personal fork of [LearnHarness](https://github.com/amosblomqvist/learnharness) (AGPL-3.0) that adds:

- **An Android app.** The LearnHarness server runs on the phone itself (Node.js 24 built for Android) inside a native WebView shell, with a phone layout.
- **Sync between a Mac and a phone.** Lessons, the knowledge graph, files the tutor opened, and shared settings sync end to end encrypted through a small relay (a Cloudflare Worker). Each device signs in with Google, then enters a sync passphrase that never leaves it.

It's built for one person's own devices. The relay only accepts its owner's Google account.

## Install

Download the latest builds from [Releases](../../releases/latest):

- **Android:** `LearnHarness-<version>.apk`. The app then offers updates from this repository (Settings → General). Android asks once to allow it to install apps.
- **Mac (Apple silicon):** `LearnHarness-<version>-arm64.dmg`. It isn't notarized, so macOS blocks the first launch. Allow it under System Settings → Privacy & Security → Open Anyway. The app tells you when a newer release is out.

## Layout

| Folder | What's there |
|---|---|
| `upstream/` | LearnHarness, based on 0.8.0, with this fork's changes: Android support, phone layout, sync (`src/sync`, `app/api/sync`), Tidy graph |
| `android/` | The Android shell (Kotlin): WebView, the on-device server, file sharing, updates. Build notes in [`android/README.md`](android/README.md) |
| `sync/` | The relay (`sync/relay`, a Cloudflare Worker with one Durable Object) and the design: [`sync/DESIGN.md`](sync/DESIGN.md) |
| `build-node/`, `build-musl/` | Building Node.js for Android and musl's loader (used to run Claude Code on the phone) |
| `scripts/` | Release builds, the Android server payload, update feeds, test helpers |

## Building

- **Both apps:** `scripts/build-release.sh <version> <versionCode>`. It needs a `.env` with the relay and Google client settings (see `scripts/make-sync-config.mjs`) and a signing key in `android/keystore/`. Neither is in this repository.
- **The Android prerequisites** (NDK, Node.js for Android, musl) are described in [`android/README.md`](android/README.md).
- **The relay:** `cd sync/relay && npm ci && npm test`. Deploy with `npx wrangler deploy`, with the secrets `OWNER_EMAIL` and `GOOGLE_CLIENT_IDS`.

## License

AGPL-3.0, like LearnHarness. See [LICENSE](LICENSE).
