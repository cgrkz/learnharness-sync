#!/bin/bash
# Build this fork's Mac app (sync/DESIGN.md "Mac app"): your relay and Google
# client are baked into electron/sync-config.json only while packaging, then
# removed, so the source tree (and its tests) never carry them.
#   scripts/build-mac.sh [version]     → upstream/dist/LearnHarness-<version>-arm64.{dmg,zip}
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:-}"
node "$ROOT/scripts/make-sync-config.mjs"
trap 'rm -f "$ROOT/upstream/electron/sync-config.json"' EXIT
cd "$ROOT/upstream"
nice -n 15 npm run build
nice -n 15 node scripts/build-server.mjs
nice -n 15 npx electron-builder --config electron-builder.fork.yml --mac --arm64 --publish never ${VERSION:+-c.extraMetadata.version=$VERSION}
codesign --verify --deep --strict dist/mac-arm64/LearnHarness.app
echo "built: $(ls dist/*.dmg)"
