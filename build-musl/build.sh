#!/bin/bash
# musl's dynamic loader for Android (lib/arm64-v8a/libldmusl.so).
#
# The Android app runs Claude Code's official Linux ARM64 build, which is
# linked against musl. Android won't execute a file an app downloads, but
# it lets an app map one as code: this loader (shipped in the APK, so it can
# be executed) maps and runs the `claude` program the app downloaded.
#
# Source: https://musl.libc.org/releases/musl-1.2.6.tar.gz (MIT), checked
# against the SHA-512 in Alpine's aports (main/musl/APKBUILD).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
VERSION=1.2.6
SHA512=1adad96eddb3a2eb0cacb3e363b0046568925fcdd75cf8b0503f2139df1f693d64730779ca0ce8131b7624ab2d37f4247bb1d3393c523de6e30d2b1d7732555c
NDK="${NDK:-$HOME/Library/Android/sdk/ndk/30.0.16248370}"
TC="$NDK/toolchains/llvm/prebuilt/darwin-x86_64"
RT="$(ls "$TC"/lib/clang/*/lib/linux/libclang_rt.builtins-aarch64-android.a | head -1)"

cd "$HERE"
[ -f "musl-$VERSION.tar.gz" ] || curl -fsSLO "https://musl.libc.org/releases/musl-$VERSION.tar.gz"
echo "$SHA512  musl-$VERSION.tar.gz" | shasum -a 512 -c -
rm -rf "musl-$VERSION" && tar xzf "musl-$VERSION.tar.gz"
cd "musl-$VERSION"
CC="$TC/bin/clang --target=aarch64-linux-musl" AR="$TC/bin/llvm-ar" RANLIB="$TC/bin/llvm-ranlib" \
	LDFLAGS="-fuse-ld=lld" LIBCC="$RT" \
	./configure --target=aarch64-linux-musl --prefix=/usr --syslibdir=/lib --disable-static >/dev/null
nice -n 20 make -j"${JOBS:-4}" lib/libc.so >/dev/null
"$TC/bin/llvm-strip" -o "$HERE/libldmusl.so" lib/libc.so
echo "built $HERE/libldmusl.so ($(du -h "$HERE/libldmusl.so" | cut -f1))"
