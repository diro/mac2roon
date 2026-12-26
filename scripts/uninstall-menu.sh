#!/usr/bin/env bash
# Remove the menu bar app from login and quit it.
set -euo pipefail
LABEL="com.diro.mac2roon.menu"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
rm -f "$PLIST"
echo "Removed ${LABEL}"
