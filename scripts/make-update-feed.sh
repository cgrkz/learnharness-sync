#!/bin/bash
# Write latest-android.yml for an APK: the Android app's auto-update feed
# (android/.../Updater.kt), the counterpart of electron-updater's
# latest-mac.yml. Upload both files to the release the feed points at
# (default: GitHub Releases "latest"; see lhUpdateFeed in build.gradle.kts).
#
#   scripts/make-update-feed.sh dist/LearnHarness-0.7.1-android.apk [out-dir]
set -euo pipefail
APK="$1"
OUT="${2:-$(dirname "$APK")}"
AAPT="$(ls -d "${ANDROID_HOME:-$HOME/Library/Android/sdk}"/build-tools/* | sort -V | tail -1)/aapt2"
badging="$("$AAPT" dump badging "$APK" | sed -n 1p)"  # sed reads it all: head would SIGPIPE aapt2 under pipefail
code="$(sed -nE "s/.*versionCode='([0-9]+)'.*/\1/p" <<<"$badging")"
name="$(sed -nE "s/.*versionName='([^']+)'.*/\1/p" <<<"$badging")"
sha="$(openssl dgst -sha512 -binary "$APK" | openssl base64 -A)"
size="$(stat -f%z "$APK" 2>/dev/null || stat -c%s "$APK")"
file="$(basename "$APK")"
cat > "$OUT/latest-android.yml" <<YML
version: $name
versionCode: $code
files:
  - url: $file
    sha512: $sha
    size: $size
path: $file
sha512: $sha
size: $size
releaseDate: '$(date -u +%Y-%m-%dT%H:%M:%S.000Z)'
YML
echo "wrote $OUT/latest-android.yml (version $name, versionCode $code)"
