#!/usr/bin/env bash
# Build the process-tap helper (macOS 14.2+, Xcode Command Line Tools).
# Rebuilding changes its ad-hoc signature, so macOS may ask for permission again.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../native"

if [ "$(uname -s)" != "Darwin" ]; then echo "The tap helper only builds on macOS."; exit 1; fi
if ! xcrun --find clang >/dev/null 2>&1; then
  echo "Install the Command Line Tools first: xcode-select --install"; exit 1
fi

mkdir -p build
xcrun clang -O2 -Wall -fobjc-arc -mmacosx-version-min=14.2 \
  -framework Foundation -framework CoreAudio \
  -Wl,-sectcreate,__TEXT,__info_plist,Info.plist \
  -o build/mac2roon-tap mac2roon-tap.m
codesign --force --sign - --identifier com.diro.mac2roon.tap build/mac2roon-tap
echo "Built native/build/mac2roon-tap"
echo "Next: play a lossless song in Apple Music, then run: npm run probe:tap"
