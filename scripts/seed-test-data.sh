#!/bin/bash
# Seed the debug app on a USB-connected phone with test data:
#   files/auth.json      {"OPENCODE_API_KEY": <opencode_key>, "EXA_API_KEY": <exa>} from ../.env
#   files/data/settings.json  every model tier = opencode-go / deepseek-v4.1-flash
# Data is piped through `adb exec-in run-as` (debug builds only); the key
# never touches the phone's shared storage or the command line.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG="${PKG:-com.learnharness.android}"

key="$(sed -nE 's/^opencode_key=//p' "$ROOT/.env" | tr -d '"'"'"' \r\n')"
[ -n "$key" ] || { echo "no opencode_key in .env" >&2; exit 1; }
exa="$(sed -nE 's/^exa=//p' "$ROOT/.env" | tr -d '"'"'"' \r\n')"

adb shell am force-stop "$PKG" || true
adb shell run-as "$PKG" mkdir -p files/data

printf '%s\n%s' "$key" "$exa" | node -e '
let s=""; process.stdin.on("data", d => s += d).on("end", () => {
  const [k, e] = s.split("\n");
  const auth = { OPENCODE_API_KEY: k };
  if (e) auth.EXA_API_KEY = e;
  process.stdout.write(JSON.stringify(auth, null, 2));
});' \
  | adb exec-in run-as "$PKG" sh -c 'umask 077; cat > files/auth.json'

# Model settings only on a fresh install: never clobber the app's other settings.
if adb shell run-as "$PKG" test -f files/data/settings.json; then
  echo "settings.json exists; leaving it"
else
node -e '
const m = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
process.stdout.write(JSON.stringify({ version: 1, models: {
  strong: { model: m, thinkingLevel: "medium" },
  cheap: { model: m, thinkingLevel: "low" },
  vision: { model: m, thinkingLevel: "low" },
} }, null, "\t"));' \
  | adb exec-in run-as "$PKG" sh -c 'cat > files/data/settings.json'
fi

adb shell run-as "$PKG" ls -la files files/data | grep -E "auth.json|settings.json"
echo "seeded (models: opencode-go/deepseek-v4.1-flash for all tiers)"
