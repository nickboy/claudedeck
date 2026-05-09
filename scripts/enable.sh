#!/usr/bin/env bash
# enable.sh — restore the ClaudeDeck launchd agent after `disable.sh`.
#
# What it does:
#   1. Rename `<name>.disabled` back to `<name>`
#   2. `launchctl load`   register the agent with launchd
#   3. Confirm the daemon is running
#
# This is the inverse of `./scripts/disable.sh`. It does NOT
# re-run the full `claudedeck install` — it only flips the existing
# LaunchAgent plist back into place. If you have never installed
# ClaudeDeck (or you ran `make uninstall`), use `./install.sh` instead.

set -euo pipefail

PLIST="$HOME/Library/LaunchAgents/com.nickboy.claudedeck.plist"
DISABLED="$PLIST.disabled"

echo "claudedeck: enabling..."

# 1. Already enabled?
if [ -f "$PLIST" ] && [ ! -f "$DISABLED" ]; then
  echo "claudedeck: already enabled (plist at $PLIST)" >&2
  if ! launchctl list 2>/dev/null | grep -q "com.nickboy.claudedeck"; then
    echo "claudedeck: but launchctl does not list it — loading now..."
    launchctl load "$PLIST"
  fi
  exit 0
fi

# 2. Disabled plist missing — user probably uninstalled
if [ ! -f "$DISABLED" ]; then
  echo "claudedeck: no disabled plist found at $DISABLED" >&2
  echo "claudedeck: nothing to enable. If you want a fresh install, run:" >&2
  echo "  ./install.sh" >&2
  exit 1
fi

# 3. Restore the plist
mv "$DISABLED" "$PLIST"
echo "claudedeck: plist restored at $PLIST"

# 4. Tell launchd about it. `launchctl load` is the legacy verb but
#    matches what install.sh uses elsewhere — the modern equivalent
#    is `launchctl bootstrap gui/$(id -u) <plist>`.
echo "claudedeck: launchctl load..."
launchctl load "$PLIST"

# 5. Verify
echo ""
echo "claudedeck: verification:"
if launchctl list 2>/dev/null | grep -q "com.nickboy.claudedeck"; then
  echo "  ✅ launchctl lists com.nickboy.claudedeck"
else
  echo "  ⚠️  launchctl does NOT list com.nickboy.claudedeck — load may have failed"
fi

# Give the daemon a moment to come up under KeepAlive, then check.
sleep 1
if pgrep -f claudedeck-daemon >/dev/null 2>&1; then
  echo "  ✅ claudedeck-daemon is running"
else
  echo "  ⚠️  claudedeck-daemon is not running yet (launchd may still be starting it)"
  echo "      run \`claudedeck status\` in a few seconds to confirm"
fi

echo ""
echo "claudedeck: ✅ enabled."
