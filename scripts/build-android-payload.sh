#!/bin/bash
# Assemble what the Android app ships:
#   android/app/src/main/assets/server.zip      the Next.js standalone server (same as the Mac app's Resources/server)
#   android/app/src/main/assets/server.version  payload id (re-extract on change)
#   android/app/src/main/jniLibs/arm64-v8a/libnode.so  Node.js 24 for Android (build-node/build.sh)
#   android/app/src/main/jniLibs/arm64-v8a/libldmusl.so musl's loader, runs Claude Code (build-musl/build.sh)
#
# Run after `npm run build && node scripts/build-server.mjs` in upstream/.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UP="$ROOT/upstream"
STANDALONE="$UP/.next/standalone"
ASSETS="$ROOT/android/app/src/main/assets"
JNI="$ROOT/android/app/src/main/jniLibs/arm64-v8a"
NODE_BIN="$ROOT/build-node/node-v24.22.3/out/Release/node"
NDK="${NDK:-$HOME/Library/Android/sdk/ndk/30.0.16248370}"
STRIP="$NDK/toolchains/llvm/prebuilt/darwin-x86_64/bin/llvm-strip"
STAGE="$(mktemp -d)/server"
trap 'rm -rf "$(dirname "$STAGE")"' EXIT

[ -f "$STANDALONE/server.js" ] || { echo "missing $STANDALONE/server.js — build upstream first" >&2; exit 1; }
for secret in auth.json .env .env.local; do
	[ ! -e "$STANDALONE/$secret" ] || { echo "REFUSING: $secret in standalone" >&2; exit 1; }
done
[ ! -e "$STANDALONE/data" ] || { echo "REFUSING: data/ in standalone" >&2; exit 1; }
# Without these the app renders unstyled: run upstream's scripts/build-server.mjs after next build.
[ -d "$STANDALONE/.next/static" ] && [ -d "$STANDALONE/public" ] || { echo "missing .next/static or public/ in standalone — run 'node scripts/build-server.mjs' in upstream/ first" >&2; exit 1; }

echo "[payload] staging standalone server"
cp -R "$STANDALONE" "$STAGE"

# Native modules: swap the Mac (darwin-arm64) builds for Android arm64 builds.
NM="$STAGE/node_modules"
rm -rf "$NM"/@napi-rs/canvas-darwin-* "$NM"/@resvg/resvg-js-darwin-* "$NM"/@img
canvas_v=$(node -p "require('$NM/@napi-rs/canvas/package.json').version")
resvg_v=$(node -p "require('$NM/@resvg/resvg-js/package.json').version")
PK="$(mktemp -d)"
for spec in "@napi-rs/canvas-android-arm64@$canvas_v" "@resvg/resvg-js-android-arm64@$resvg_v"; do
	name="${spec%@*}"
	(cd "$PK" && npm pack "$spec" --silent >/dev/null)
	tgz=$(ls "$PK"/*.tgz | head -1)
	mkdir -p "$NM/$name"
	tar -xzf "$tgz" -C "$NM/$name" --strip-components=1
	rm -f "$tgz"
	echo "[payload] native: $spec"
done
rm -rf "$PK"

# Build-time-only weight the server never loads at runtime.
find "$NM" -name "*.d.ts" -delete
find "$NM" -name "*.map" -delete
rm -rf "$NM"/typescript "$NM"/.bin

# Symlinks (Turbopack's hashed external aliases in .next/node_modules) must stay
# links: Node resolves a package's dependencies from its real location, and a
# copy would also load a second instance of the module. Java's zip reader can't
# restore links, so record them in a manifest the app replays after unpacking.
(cd "$STAGE" && find . -type l | sed 's|^\./||' | while read -r link; do
	printf '%s\t%s\n' "$link" "$(readlink "$link")"
	rm "$link"
done) > "$STAGE/.lh-symlinks"
echo "[payload] symlinks: $(wc -l < "$STAGE/.lh-symlinks" | tr -d ' ')"

echo "[payload] zipping"
mkdir -p "$ASSETS"
rm -f "$ASSETS/server.zip"
(cd "$STAGE" && zip -qr -X "$ASSETS/server.zip" .)
id="$(shasum -a 256 "$ASSETS/server.zip" | cut -c1-16)"
printf '%s\n' "$id" > "$ASSETS/server.version"
echo "[payload] server.zip $(du -h "$ASSETS/server.zip" | cut -f1) id=$id"

if [ -f "$NODE_BIN" ]; then
	mkdir -p "$JNI"
	"$STRIP" -o "$JNI/libnode.so" "$NODE_BIN"
	chmod 755 "$JNI/libnode.so"
	# Node links the NDK's shared C++ runtime.
	cp "$NDK/toolchains/llvm/prebuilt/darwin-x86_64/sysroot/usr/lib/aarch64-linux-android/libc++_shared.so" "$JNI/libc++_shared.so"
	echo "[payload] libnode.so $(du -h "$JNI/libnode.so" | cut -f1)"
else
	echo "[payload] WARNING: $NODE_BIN not built yet" >&2
fi

if [ -f "$ROOT/build-musl/libldmusl.so" ]; then
	install -m 755 "$ROOT/build-musl/libldmusl.so" "$JNI/libldmusl.so"
	echo "[payload] libldmusl.so $(du -h "$JNI/libldmusl.so" | cut -f1)"
else
	echo "[payload] WARNING: build-musl/libldmusl.so not built (Claude Code won't run)" >&2
fi
