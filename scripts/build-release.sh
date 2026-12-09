#!/bin/bash
# Build this fork's Mac and Android apps with sync (sync/DESIGN.md).
#   scripts/build-release.sh <version> <android-version-code>
# → dist/LearnHarness-<version>-arm64.dmg / -mac.zip   (Mac, ad-hoc signed)
#   dist/LearnHarness-<version>.apk                      (Android, your release key)
#   dist/LearnHarness-<version>-migration.apk            (Android, the old development
#                                                         key: installs over the current
#                                                         app so it can sync first)
# Low priority, one heavy step at a time (the laptop stays usable).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:?version, e.g. 0.7.0-sync.1}"
CODE="${2:?Android versionCode, e.g. 3}"
node "$ROOT/scripts/make-sync-config.mjs"
trap 'rm -f "$ROOT/upstream/electron/sync-config.json"' EXIT

cd "$ROOT/upstream"
nice -n 15 npm run build
nice -n 15 node scripts/build-server.mjs
nice -n 15 npx electron-builder --config electron-builder.fork.yml --mac --arm64 --publish never -c.extraMetadata.version="$VERSION"
codesign --verify --deep --strict dist/mac-arm64/LearnHarness.app
cp dist/LearnHarness-"$VERSION"-arm64.dmg dist/LearnHarness-"$VERSION"-arm64-mac.zip dist/latest-mac.yml "$ROOT/dist/"

cd "$ROOT"
nice -n 15 scripts/build-android-payload.sh
cd "$ROOT/android"
nice -n 15 ./gradlew --max-workers=4 assembleRelease -PlhVersionCode="$CODE" -PlhVersionName="$VERSION" -PlhDebugSigning=true
cp app/build/outputs/apk/release/app-release.apk "$ROOT/dist/LearnHarness-$VERSION-migration.apk"
nice -n 15 ./gradlew --max-workers=4 assembleRelease -PlhVersionCode="$CODE" -PlhVersionName="$VERSION"
cp app/build/outputs/apk/release/app-release.apk "$ROOT/dist/LearnHarness-$VERSION.apk"
"$ROOT/scripts/make-update-feed.sh" "$ROOT/dist/LearnHarness-$VERSION.apk" "$ROOT/dist"
ls -la "$ROOT/dist"
