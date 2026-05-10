#!/bin/sh
# claudedeck-statusline — Claude Code statusline command. Two jobs:
#
#   1. Forward the per-turn JSON to the ClaudeDeck daemon so the
#      Stream Deck slot can show context-window %.
#   2. Print a useful one-line status to stdout so Claude Code's
#      TUI status bar isn't blank. (Configuring a statusline command
#      makes Claude Code use ONLY that command's stdout — no fallback
#      to the built-in display. An empty stdout = empty status bar.)
#
# Installed by `claudedeck install` to ~/.local/bin/claudedeck-statusline
# and registered in ~/.claude/settings.local.json (and project-local
# settings files when present) as the statusLine command. Users with
# their own custom statusline are skipped at install time — see README.

set -e

# Capture stdin once. Claude Code passes a JSON object per turn; we
# extract a few fields for the visible status line and forward the
# whole body to the daemon for the Stream Deck slot.
INPUT="$(cat)"

# Tolerate missing jq / missing fields gracefully — the statusline is
# on the hot path; it must never break Claude Code.
if command -v jq > /dev/null 2>&1; then
  SID="$(printf '%s' "$INPUT" | jq -r '.session_id // empty' 2> /dev/null || true)"
  MODEL="$(printf '%s' "$INPUT" | jq -r '.model.display_name // .model_id // "claude"' 2> /dev/null || echo "claude")"
  PCT="$(printf '%s' "$INPUT" | jq -r '.context_window.used_percentage // 0' 2> /dev/null || echo 0)"
  COST="$(printf '%s' "$INPUT" | jq -r '.cost.total_cost_usd // 0' 2> /dev/null || echo 0)"
  CWD="$(printf '%s' "$INPUT" | jq -r '.workspace.current_dir // .cwd // ""' 2> /dev/null || echo "")"
  CWD_BASE="$(printf '%s' "$CWD" | sed 's:.*/::')"
else
  SID=""
  MODEL="claude"
  PCT=0
  COST=0
  CWD_BASE=""
fi

# Forward to daemon — fire-and-forget, 1 s cap so a hung daemon never
# stalls Claude Code.
if [ -n "$SID" ]; then
  printf '%s' "$INPUT" \
    | curl -sf -m 1 -X POST "http://127.0.0.1:9127/context/$SID" \
        -H "Content-Type: application/json" \
        --data-binary @- > /dev/null 2>&1 &
fi

# Threshold-driven ANSI color on the percentage so the at-a-glance
# signal matches what shows up on the Stream Deck donut. Green <50%,
# yellow 50-79%, red ≥80%.
PCT_INT=${PCT%.*}
case 1 in
  $(( PCT_INT >= 80 )) )
    PCT_COLOR='\033[31m' ;;  # red
  $(( PCT_INT >= 50 )) )
    PCT_COLOR='\033[33m' ;;  # yellow
  *)
    PCT_COLOR='\033[32m' ;;  # green
esac
RESET='\033[0m'
DIM='\033[2m'

# Emit a compact, Claude-Code-style status line:
#   <model> · ctx <pct>% · $<cost> · <cwd-base>
# All fields are space-padded; missing values gracefully drop out.
LINE="${MODEL}"
LINE="${LINE} ${DIM}·${RESET} ctx ${PCT_COLOR}${PCT_INT}%${RESET}"
if [ "$(printf '%s' "$COST" | awk '{print ($1 > 0)}')" = "1" ]; then
  LINE="${LINE} ${DIM}·${RESET} \$$(printf '%.2f' "$COST" 2> /dev/null || printf '%s' "$COST")"
fi
if [ -n "$CWD_BASE" ]; then
  LINE="${LINE} ${DIM}·${RESET} ${CWD_BASE}"
fi
printf '%b\n' "$LINE"
