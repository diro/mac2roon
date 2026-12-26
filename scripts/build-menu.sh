#!/usr/bin/env bash
# Build the menu bar app (needs the Xcode Command Line Tools).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../native"

if [ "$(uname -s)" != "Darwin" ]; then echo "The menu bar app only builds on macOS."; exit 1; fi
if ! xcrun --find clang >/dev/null 2>&1; then
  echo "Install the Command Line Tools first: xcode-select --install"; exit 1
fi

APP=build/mac2roon.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp Menu-Info.plist "$APP/Contents/Info.plist"
xcrun clang -O2 -Wall -fobjc-arc -mmacosx-version-min=11.0 -framework AppKit \
  -o "$APP/Contents/MacOS/mac2roon" mac2roon-menu.m
codesign --force --sign - "$APP"
echo "Built native/$APP"
