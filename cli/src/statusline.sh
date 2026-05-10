#!/bin/sh
# claudedeck-statusline — pipe Claude Code's statusline JSON to the
# ClaudeDeck daemon so it can show per-session context-window % on
# Stream Deck slot keys. Stays out of the user's UX otherwise: outputs
# nothing to stdout, so Claude Code's default status display is
# unchanged.
#
# Installed by `claudedeck install` to ~/.local/bin/claudedeck-statusline
# and registered in ~/.claude/settings.local.json as the statusLine
# command. Users with their own custom statusline are skipped at install
# time and can chain manually if they want — see the README.
#
# Why not write the forward in TypeScript inside the daemon binary:
# Claude Code spawns the statusline command on every turn. Spawning a
# 50 MB Bun-compile binary just to forward a JSON blob would be
# wasteful. /bin/sh + curl is < 1 ms cold start.

set -e

# Capture stdin once. Claude Code sends a JSON object per turn; we
# extract session_id and forward the whole body to the daemon.
INPUT="$(cat)"

# Tolerate missing jq / missing session_id gracefully — the statusline
# is on the hot path, must never break Claude Code.
if command -v jq > /dev/null 2>&1; then
  SID="$(printf '%s' "$INPUT" | jq -r '.session_id // empty' 2> /dev/null || true)"
else
  SID=""
fi

if [ -n "$SID" ]; then
  # Fire-and-forget. -m 1 caps at 1s so a hung daemon never stalls
  # Claude Code. -sf silences output, -X POST avoids any default GET
  # fallback, --data-binary preserves the JSON exactly.
  printf '%s' "$INPUT" \
    | curl -sf -m 1 -X POST "http://127.0.0.1:9127/context/$SID" \
        -H "Content-Type: application/json" \
        --data-binary @- > /dev/null 2>&1 \
    || true
fi

# Empty stdout → Claude Code falls back to its built-in statusline.
exit 0
