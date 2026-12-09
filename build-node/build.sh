#!/bin/bash
# Cross-compile Node.js (official nodejs.org source) for Android arm64 on a macOS host.
# Host tools go through hostwrap/ (Apple clang + GNU-flag filter); target uses the NDK.
set -e
B="$(cd "$(dirname "$0")" && pwd)"
NDK="${NDK:-$HOME/Library/Android/sdk/ndk/30.0.16248370}"
TC="$NDK/toolchains/llvm/prebuilt/darwin-x86_64/bin"
cd "$B/node-v24.22.3"
export CC_host="$B/hostwrap/cc" CXX_host="$B/hostwrap/cxx" AR_host="$B/hostwrap/ar"
if [ "$1" = "configure" ] || [ ! -f out/Makefile ]; then ./android-configure "$NDK" 26 arm64; fi
export PATH="$PATH:$TC"
export GYP_DEFINES="target_arch=arm64 v8_target_arch=arm64 android_target_arch=arm64 host_os=darwin OS=android android_ndk_path=$NDK"
export CC="$TC/aarch64-linux-android26-clang" CXX="$TC/aarch64-linux-android26-clang++"
# Pin the target archiver in the generated Makefile (make 3.81 drops dotted overrides for sub-makes).
sed -i '' "s|^AR.target ?= .*|AR.target ?= $TC/llvm-ar|" out/Makefile
grep -q "^AR.target ?= $TC/llvm-ar" out/Makefile
nice -n 20 make -j"${JOBS:-4}"
