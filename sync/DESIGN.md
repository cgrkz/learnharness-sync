# LearnHarness sync — design

Personal sync of LearnHarness between your MacBook and your Android phone.
Decided with you on 2026-12-09 (the /grill-me session). The owner's own setup notes stay out of this repository.

## Decisions

| Question | Decision |
|---|---|
| Who | Just you (one Google account), built so it could grow later |
| Mac off? | Must work with the Mac off: an always-on relay holds the data |
| How live | After each reply. A reply still running elsewhere shows read-only ("Running on MacBook…"); the lock frees after 2 min without a heartbeat |
| What syncs | Lessons and practice sessions (with delivered background-agent results), the knowledge graph, attachments, settings for appearance, tutor behaviour, graph display and dictation language |
| Per device | Model choices, API keys, provider sign-ins (ChatGPT, Claude Code), file-access folders, custom provider, auto-update |
| Privacy | End to end encrypted, titles included. The relay sees only opaque IDs, sizes and times |
| Sign-in | Sign in with Google (only your account is accepted), then your sync passphrase once per device |
| Conflicts | New lessons and graph additions merge. A lesson changed on both devices before syncing is kept twice: the remote one keeps its place, the local one becomes "… (from Phone)" / "… (from MacBook)" |
| Deletes | Sync, restorable for 30 days (Settings → Sync → Recently deleted) |
| First sync | Merge everything on both devices |
| Timing | Automatic while the app is open: upload after every change, instant pull when the other device changes something, on open/resume. Nothing while closed |
| Attachments | Phone copies files as now. The Mac reads files and folders in place and syncs only the files the tutor actually opened. Downloads happen when a lesson needs them. Any connection by default; a setting allows "Wi-Fi only for big files" |
| Graph duplicates | A "Tidy graph" button merges duplicate ideas only when you press it |
| Backend | A relay in your own free Cloudflare account |
| Controls | Device list with remove, change passphrase, sign out |
| Mac app | Your own unsigned build from this repo replaces the official app (data backed up first); it tells you about new releases and you install them by hand |
| Android | New release signing key (`android/keystore/`); updates come from your own GitHub releases |
| Releases | A new public GitHub repo with source and builds (AGPL) |
| Upstream | Official LearnHarness releases are merged in when you ask |
| Rollout | Phases, each tested before the next: (1) sign-in, lessons, graph merge, settings, trash, status; (2) attachments; (3) Tidy graph. Develop on test data and a test relay; back up and switch on real data only after a phase passes |

## Architecture

```
 Mac LearnHarness server ──┐                         ┌── Phone LearnHarness server
  (sync engine, src/sync)  │  HTTPS + WebSocket       │   (same sync engine)
                           ▼                          ▼
              Cloudflare Worker → one Durable Object "Vault" (SQLite)
              devices · keyring · records · leases · notify
```

### Relay (`sync/relay`)

- **Worker plus one Durable Object.** A single SQLite-backed Durable Object serialises every write for the one user and fans out change notifications over hibernating WebSockets. It runs on the free plan.
- **Authentication.**
  - `POST /v1/auth/google {idToken, device}` verifies a Google ID token: RS256 against Google's JWKS, the issuer, the audience (one of your client IDs), expiry, a verified email, and an email equal to `OWNER_EMAIL`.
  - It then issues a random device token. Only its SHA-256 is stored.
  - Every other call uses `Authorization: Bearer <device token>`.
- **Keyring.** `GET/PUT /v1/keyring` stores the wrapped data key: scrypt parameters, a salt, and the data key sealed with AES-GCM. Writes are compare-and-swap. Changing the passphrase re-wraps the same data key, so no data is re-encrypted.
- **Records.**
  - `POST /v1/records` takes a batch of `{id, baseRev, deleted, payload}`.
  - Each item is compare-and-swap on the revision. A mismatch answers 409 with the current copy.
  - Each accepted write gets a new global `seq`.
  - `GET /v1/changes?since=` pages records by `seq`.
- **Trash.** A deleted record keeps its encrypted payload for 30 days, then an alarm clears it.
- **Leases.** `PUT/DELETE /v1/leases/:id` marks a record as having a reply in progress, with a TTL of 2 minutes renewed by a heartbeat. Leases are included in `/v1/changes` responses.
- **Devices.** `GET /v1/devices`, `DELETE /v1/devices/:id` (revokes the token).
- **Notifications.** `GET /v1/notify` is a WebSocket that pushes `{seq}` after every write.

### Encryption (client side, `src/sync/crypto.ts`)

- **Data key.** A 32-byte random data key (DK), and `KEK = scrypt(passphrase, salt)`. The keyring holds `AES-256-GCM(KEK, DK)`.
- **Subkeys.** HKDF(DK) gives `enc` for payloads and `id` for record IDs.
- **Payloads.** `v1 ‖ nonce ‖ AES-256-GCM(enc, gzip(json))`, with the record ID as associated data.
- **Record IDs.** `base64url(HMAC(id, "<unit key>"))`, so the relay can't tell a lesson from a graph line.

### Sync engine (`upstream/src/sync`, runs inside the LearnHarness server)

- **Finding changes.** It scans the data directory for changes rather than hooking every writer, which keeps the upstream patch small. Sync state is stored per device in `data/sync/` and is never synced itself.
- **Units** (the local things that become records):
  - `chat:<id>`: one whole chat file. Compare-and-swap on the revision; divergence is kept twice.
  - `line:<ledger>:<sha256>`: one line of `nodes`, `chains`, `sessions` or `coverage.jsonl`. Lines are immutable; a line removed locally becomes a tombstone, so the ledgers merge as an observed-remove set.
  - `source:<id>` and `position:<id>`: per-key entries of `sources.json` and `positions.json`, last writer wins.
  - `file:<relative path>`: whole small files (`source-organization.json`, `render-settings.json`, themes, prompt overrides), last writer wins.
  - `settings`: the synced subset of `settings.json`, merged into the local file so per-device fields stay put.
- **Each cycle.**
  1. Pull changes since the cursor, then apply each one. If the local copy is unchanged since the last sync, the remote version is written. If both changed, the conflict rule above applies.
  2. Push local units whose hash changed, with `baseRev` equal to the last synced revision. A 409 triggers pull and retry.
- **Running replies.** A chat with a reply running locally is neither pushed nor overwritten until the reply settles. While it runs, this device holds the lease. On the other device that lesson is read-only: `POST /api/chat` answers 409 ("A turn is already running") until the lease ends or lapses.
- **Triggers.**
  - A 30 s timer while the app runs.
  - A reply starting or finishing syncs within 300 ms, so the lease and the final answer move at once.
  - Lesson and job events (chats changed, record changed, jobs changed), debounced 2 s.
  - Every store write to `settings.json`, `graph/`, `themes/` or `prompts/` (the hook in `src/store/atomic-write.ts`), debounced 2 s. Sync's own writes don't count.
  - The relay's WebSocket pings. Each names the device that caused it (`by`), so a device skips its own and pulls on the other's, including lease changes, which don't move `seq`.
  - After applying remote changes the engine emits the existing events, so the sidebar and graph refresh.
- **Credentials.** The device token and data key live next to the auth file (`sync-credentials.json`, mode 0600). Later they will be wrapped with the macOS Keychain (Electron safeStorage) or the Android Keystore.

### App (phase 1 UI)

- **Settings → Sync:** Sign in with Google, the passphrase, the device list, change passphrase, sign out, Recently deleted, and later the Wi-Fi-only switch and the Tidy graph button.
- **Sidebar:** sync status (synced, syncing, offline).
- **Lessons:** a read-only banner while a reply runs on the other device.
- **Sign-in flow (both devices):** the installed-app flow with PKCE and the Google *Desktop* client (`src/sync/google-oauth.ts`).
  - The app opens Google's page in the system browser.
  - A one-off listener on a random `127.0.0.1` port inside the LearnHarness server receives the redirect. This works on the phone too, because the browser and the app's server share the phone's loopback.
  - The ID token goes to the relay, which issues a device token.
  - The Android and Web OAuth clients aren't used. They're harmless to keep.

## What was built (2026-12-09)

| Piece | Where |
|---|---|
| Relay (Worker + SQLite Durable Object): devices, keyring, records, change feed, leases, trash, file blobs, WebSocket notify | `sync/relay/src` (tests: `sync/relay/test`, `npm test`) |
| Deployed relay | `https://learnharness-sync.learnharness-sync-relay.workers.dev` (Cloudflare secrets `OWNER_EMAIL`, `GOOGLE_CLIENT_IDS`) |
| Encryption, units, engine, attachments, credentials, Google sign-in, service | `upstream/src/sync/*` |
| API | `upstream/app/api/sync/*`; Tidy graph is `app/api/graph/tidy` |
| UI | Settings → Sync (`components/settings/sync-section.tsx`), sidebar status and lesson banner (`components/sync-indicator.tsx`), Settings → Graph → Tidy graph (`components/settings/graph-tidy.tsx`) |
| Tool hook for files from the other device | `upstream/src/agent/tools/remote-files.ts`, used by `read` and the PDF reader |
| Mac build | `upstream/electron-builder.fork.yml`, `electron/sync-config.cjs`, settings generated by `scripts/make-sync-config.mjs` |
| Android build | `android/sync.properties` (generated), `android/keystore/` (release key), `NetworkState.kt` (mobile-data flag) |
| Tests | `upstream/tests/sync-*.test.ts`, `graph-tidy.test.ts` (two devices through an in-process relay), `store-write-hook.test.ts` |
| Phone test copy | `./gradlew assembleDebug -PlhSyncTest=true`: "LH Sync Test" (`com.learnharness.android.synctest`), installs beside the real app, syncs through `wrangler dev` on the Mac via `adb reverse tcp:8787 tcp:8787`. `scripts/device-cdp.mjs cookie` (with `LH_PKG`) saves its session cookie so the Mac can call its server through `adb forward` |

**Security notes**
- The tutor's file tools refuse `sync-credentials.json`, like `auth.json`.
- The relay never receives titles, text, lesson IDs, file names or file contents.
- Record and file IDs are HMACs under your key.
