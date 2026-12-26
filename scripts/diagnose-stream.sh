#!/usr/bin/env bash
# Why does Roon not fetch the stream? Checks the network, then runs this version
# and origin/main for a few seconds each and shows what Roon says to them.
# Play something in Apple Music first. Pairing tokens are removed from the output.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
WORK="$(mktemp -d)"
PID=""
cleanup() {
  [ -n "$PID" ] && kill "$PID" 2>/dev/null
  git worktree remove --force "$WORK/main" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

if lsof -nP -iTCP:4747 -sTCP:LISTEN; then echo "Port 4747 is in use: stop mac2roon first (Ctrl+C)."; exit 1; fi

echo "== Mac"
node -v
ifconfig | awk '/^[a-z]/{i=$1} /inet /&&$2!="127.0.0.1"{print i,$2}'
/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate
/usr/libexec/ApplicationFirewall/socketfilterfw --getblockall
/usr/libexec/ApplicationFirewall/socketfilterfw --listapps | grep -A1 -i node
osascript -e 'tell application "Music" to get player state'

run() { # name, folder
  echo; echo "== $1"
  (cd "$2" && LOG_LEVEL=debug exec node src/index.mjs) >"$WORK/log" 2>&1 &
  PID=$!
  sleep 6
  URL="$(grep -o 'http://[^ ]*:4747' "$WORK/log" | head -1)"
  echo "from this Mac: $URL/health -> $(curl -s -m 3 "$URL/health")"
  sleep 6
  kill "$PID"; wait "$PID" 2>/dev/null; PID=""
  grep -vE 'zones_seek_changed|zones_changed|ping:1|osascript|getNowPlaying' "$WORK/log" |
    sed -E 's/("?token"?: ?)"[^"]*"/\1"(removed)"/g' | cut -c1-600 | head -70
}

run "this version" "$PWD"
git fetch -q origin main && git worktree add -q --detach "$WORK/main" origin/main &&
  ln -s "$PWD/node_modules" "$WORK/main/node_modules" && cp config.json "$WORK/main/" 2>/dev/null
run "main" "$WORK/main"
