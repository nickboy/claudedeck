#!/usr/bin/env bash
# install.sh — one-command ClaudeDeck install.
#
# Flags:
#   --skip-launchctl  Write plist but do not bootstrap launchd. Useful for
#                     local dev where you'll start the daemon yourself.
#   --uninstall       Reverse a previous install (forwarded to `claudedeck
#                     setup --uninstall`). Does not require binaries to be
#                     present.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v bun >/dev/null 2>&1; then
  echo "claudedeck: bun is required (>= 1.2)." >&2
  echo "  Install with: brew install oven-sh/bun/bun" >&2
  exit 1
fi

case " $* " in
  *" --uninstall "*)
    bun run "$REPO_ROOT/cli/src/claudedeck.ts" setup --uninstall "$@"
    exit $?
    ;;
esac

echo "claudedeck: installing dependencies..."
bun install --frozen-lockfile --cwd "$REPO_ROOT"

echo "claudedeck: compiling + setting up..."
exec bun run "$REPO_ROOT/cli/src/claudedeck.ts" install "$@"
