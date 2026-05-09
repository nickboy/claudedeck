#!/usr/bin/env bash
# disable.sh — temporarily pause the ClaudeDeck launchd agent.
#
# What it does:
#   1. `launchctl unload`   stop the running daemon
#   2. SIGKILL any orphaned `claudedeck-daemon` process
#   3. Rename the LaunchAgent plist to `<name>.disabled` so launchd
#      will not relaunch it on next login
#
# What it does NOT do:
#   - does not delete `~/.local/bin/claudedeck-daemon` or `claudedeck`
#   - does not touch `~/.claudedeck/` config or logs
#   - does not modify Claude Code hooks in `settings.local.json`
#
# Re-enable with: `./scripts/enable.sh` (or `make enable`).
#
# Use this when you want to silence ClaudeDeck temporarily — for
# debugging unrelated app behaviour, isolating AppleScript /
# AppleEvent issues, or simply turning the integration off without
# committing to a full `make uninstall`.

set -euo pipefail

PLIST="$HOME/Library/LaunchAgents/com.nickboy.claudedeck.plist"
DISABLED="$PLIST.disabled"

echo "claudedeck: disabling..."

# 1. Already disabled?
if [ ! -f "$PLIST" ] && [ -f "$DISABLED" ]; then
  echo "claudedeck: already disabled (plist already at $DISABLED)" >&2
  # Still kill any leftover process, just in case
  if pgrep -f claudedeck-daemon >/dev/null 2>&1; then
    pkill -9 -f claudedeck-daemon || true
    echo "claudedeck: killed leftover daemon process"
  fi
  exit 0
fi

# 2. Plist missing entirely?
if [ ! -f "$PLIST" ]; then
  echo "claudedeck: no plist found at $PLIST — nothing to disable" >&2
  echo "claudedeck: (claudedeck may have never been installed via launchd)" >&2
  exit 1
fi

# 3. Stop the running daemon. `launchctl unload` is idempotent enough
#    that we ignore its exit code — if it was never loaded we still
#    want to proceed to renaming the plist.
echo "claudedeck: launchctl unload..."
launchctl unload "$PLIST" 2>/dev/null || true

# 4. Belt-and-suspenders: kill any straggler the daemon left behind
#    (e.g. KeepAlive raced our unload, or `bun build --compile` is
#    still running an older copy from a different path).
if pgrep -f claudedeck-daemon >/dev/null 2>&1; then
  pkill -9 -f claudedeck-daemon || true
  echo "claudedeck: killed leftover daemon process"
fi

# 5. Rename the plist so `launchctl bootstrap` on next login won't
#    pick it back up. We keep the file (renamed) so enable.sh can
#    flip it back without re-running `claudedeck install`.
mv "$PLIST" "$DISABLED"
echo "claudedeck: plist parked at $DISABLED"

# 6. Verify
echo ""
echo "claudedeck: verification:"
if launchctl list 2>/dev/null | grep -q "com.nickboy.claudedeck"; then
  echo "  ⚠️  launchctl still lists com.nickboy.claudedeck — manual unload may be needed:"
  echo "      launchctl bootout gui/\$(id -u)/com.nickboy.claudedeck"
else
  echo "  ✅ launchctl no longer lists com.nickboy.claudedeck"
fi
if pgrep -f claudedeck-daemon >/dev/null 2>&1; then
  echo "  ⚠️  claudedeck-daemon still running — try: pkill -9 -f claudedeck-daemon"
else
  echo "  ✅ no claudedeck-daemon process"
fi

echo ""
echo "claudedeck: ✅ disabled. Re-enable with ./scripts/enable.sh"
