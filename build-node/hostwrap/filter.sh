#!/bin/bash
# Host-toolset wrapper for cross-building Node for Android on a macOS host.
# gyp's Android ("linux" flavor) Makefile passes GNU ld flags that Apple's ld rejects.
tool="$1"; shift
args=()
for a in "$@"; do
  case "$a" in
    -Wl,--start-group|-Wl,--end-group|-Wl,--whole-archive|-Wl,--no-whole-archive|-Wl,--as-needed|-Wl,--no-as-needed) ;;
    -Wl,-soname=*|-Wl,-z,*|-Wl,--gc-sections|-Wl,--icf=*|-Wl,--build-id*|-Wl,--exclude-libs*|-Wl,-Bsymbolic*) ;;
    -lrt|-latomic|-static-libstdc++|-static-libgcc|-pie|-Wl,-pie) ;;
    *) args+=("$a") ;;
  esac
done
# Link steps (no -c): abseil's cctz needs CoreFoundation on macOS.
compile=0; for a in "${args[@]}"; do [ "$a" = "-c" ] && compile=1; done
[ $compile -eq 0 ] && args+=(-framework CoreFoundation)
# Compile steps: baseline ARMv8 only. mksnapshot derives the phone's embedded
# builtins from the host compiler's __ARM_FEATURE_* macros; Apple clang's M1
# default (JSCVT, DOTPROD, LSE, AES) produced FJCVTZS → SIGILL on a Pixel 6.
[ $compile -eq 1 ] && args=(-march=armv8-a "${args[@]}")
exec /usr/bin/$tool "${args[@]}"
