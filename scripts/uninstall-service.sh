#!/usr/bin/env bash
# Stop and remove the mac2roon LaunchAgent.
set -euo pipefail
LABEL="com.diro.mac2roon"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
rm -f "$PLIST"
if [ -f "$HOME/Library/LaunchAgents/${LABEL}.menu.plist" ]; then "$(dirname "${BASH_SOURCE[0]}")/uninstall-menu.sh"; fi
echo "Removed ${LABEL} and $PLIST"
