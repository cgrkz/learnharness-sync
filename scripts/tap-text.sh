#!/bin/bash
# Tap the first on-screen Android view whose text (or content-desc) equals $1.
set -euo pipefail
adb shell uiautomator dump /sdcard/lh-ui.xml >/dev/null 2>&1
xml="$(adb exec-out cat /sdcard/lh-ui.xml)"
adb shell rm -f /sdcard/lh-ui.xml
b=$(printf '%s' "$xml" | tr '<' '\n' | grep -E "(text|content-desc)=\"$1\"" | grep -oE 'bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' | head -1)
[ -n "$b" ] || { echo "not found: $1" >&2; exit 1; }
read -r x1 y1 x2 y2 <<<"$(echo "$b" | grep -oE '[0-9]+' | tr '\n' ' ')"
adb shell input tap $(( (x1 + x2) / 2 )) $(( (y1 + y2) / 2 ))
echo "tapped $1"
