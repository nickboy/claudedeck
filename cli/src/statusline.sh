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
# Visible display is *delegated* to the user's pre-existing
# statusline script (`~/.local/bin/claude-statusline` by convention)
# when present — many users have richer custom statuslines that we
# shouldn't clobber by writing our own simpler one over them.
# Override the delegation target via `CLAUDEDECK_STATUSLINE_DELEGATE`.
# When no delegate exists, we fall back to our own minimal output.
#
# Installed by `claudedeck install` to ~/.local/bin/claudedeck-statusline
# and registered as the statusLine command in
# ~/.claude/settings.local.json + every project's settings.local.json
# (user-level at install time, project-level on SessionStart via the
# daemon's auto-patcher).

set -e

# Capture stdin once. Claude Code passes a JSON object per turn; we
# need to forward the whole body to the daemon AND replay it to the
# delegate script's stdin.
INPUT="$(cat)"

# Extract the session_id (the only field we need for daemon routing).
# jq is the only hard dependency — without it the forwarding step
# becomes a no-op, but the delegated visible statusline still works.
if command -v jq > /dev/null 2>&1; then
  SID="$(printf '%s' "$INPUT" | jq -r '.session_id // empty' 2> /dev/null || true)"
else
  SID=""
fi

# Forward to daemon — fire-and-forget in the background, 1 s curl cap
# so a hung daemon never stalls Claude Code's TUI redraw.
if [ -n "$SID" ]; then
  printf '%s' "$INPUT" \
    | curl -sf -m 1 -X POST "http://127.0.0.1:9127/context/$SID" \
        -H "Content-Type: application/json" \
        --data-binary @- > /dev/null 2>&1 &
fi

# Visible statusline. Prefer the user's pre-existing script (likely
# more polished than ours); fall back to a minimal compact line when
# no delegate is present.
DELEGATE="${CLAUDEDECK_STATUSLINE_DELEGATE:-$HOME/.local/bin/claude-statusline}"
if [ -x "$DELEGATE" ] && [ "$DELEGATE" != "$0" ]; then
  # Pipe stdin verbatim so the delegate sees the same JSON Claude
  # Code would have sent it directly. Trailing exec so any output
  # the delegate produces goes through unchanged.
  printf '%s' "$INPUT" | "$DELEGATE"
  exit $?
fi

# Fallback: minimal compact line. Used when no delegate exists.
if command -v jq > /dev/null 2>&1; then
  MODEL="$(printf '%s' "$INPUT" | jq -r '.model.display_name // .model_id // "claude"' 2> /dev/null || echo "claude")"
  PCT="$(printf '%s' "$INPUT" | jq -r '.context_window.used_percentage // 0' 2> /dev/null || echo 0)"
  COST="$(printf '%s' "$INPUT" | jq -r '.cost.total_cost_usd // 0' 2> /dev/null || echo 0)"
  CWD="$(printf '%s' "$INPUT" | jq -r '.workspace.current_dir // .cwd // ""' 2> /dev/null || echo "")"
  CWD_BASE="$(printf '%s' "$CWD" | sed 's:.*/::')"
else
  MODEL="claude"
  PCT=0
  COST=0
  CWD_BASE=""
fi

# Threshold-driven ANSI color on the percentage so the at-a-glance
# signal matches what shows up on the Stream Deck donut.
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

LINE="${MODEL}"
LINE="${LINE} ${DIM}·${RESET} ctx ${PCT_COLOR}${PCT_INT}%${RESET}"
if [ "$(printf '%s' "$COST" | awk '{print ($1 > 0)}')" = "1" ]; then
  LINE="${LINE} ${DIM}·${RESET} \$$(printf '%.2f' "$COST" 2> /dev/null || printf '%s' "$COST")"
fi
if [ -n "$CWD_BASE" ]; then
  LINE="${LINE} ${DIM}·${RESET} ${CWD_BASE}"
fi
printf '%b\n' "$LINE"
