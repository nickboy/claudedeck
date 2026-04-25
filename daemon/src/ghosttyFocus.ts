import { spawn } from "node:child_process";

/**
 * Build the AppleScript that activates Ghostty.app and selects the
 * tab whose `focused terminal pid` is in `ancestorPids` — the chain
 * recorded by ptyRunner at startup.
 *
 * Two-step strategy needed because Ghostty's AS dictionary makes
 * `selected tab` of window READ-ONLY (verified — `set selected tab
 * of window to t` errors with -10006 "Can't set"). The dictionary
 * exposes a getter but no setter, no `select` method on tabs, no
 * `to frontmost` hook. So we:
 *
 *   1. AS finds the matching tab and captures its `name` (title).
 *   2. System Events clicks the menu item with that name in the
 *      Window menu of Ghostty's process — macOS routes the click
 *      to that tab, same as if the user picked it from the menu.
 *
 * Why match by pid list rather than by title alone: titles get
 * clobbered by OMZ termsupport.zsh and by Claude itself (verified —
 * see `docs/2026-04-21-jump-to-tab-feasibility.md` §6.0). Process
 * tree is the only stable identifier.
 *
 * Why a pid LIST rather than one shellPid: Ghostty reports the
 * foreground process group leader, which can be ptyRunner / bun /
 * bash / zsh depending on what's running. We send all of them and
 * AS matches whichever one Ghostty has cached for that tab.
 *
 * If no match is found we fall back to bare `activate` so the user
 * lands on Ghostty's foreground — they can ⌘-click the right tab.
 *
 * Pure / synchronous — exposed so tests can assert the script shape
 * without forking osascript.
 */
export function buildGhosttyAppleScript(ancestorPids: number[] | undefined): string {
  const validPids = (ancestorPids ?? []).filter((p) => Number.isInteger(p) && p > 0);
  if (validPids.length === 0) {
    return 'tell application "Ghostty" to activate';
  }
  // AS list literal: `{1, 2, 3}` — the `is in` operator works against it.
  const asList = `{${validPids.join(", ")}}`;
  return `tell application "Ghostty"
  activate
  set targetName to ""
  repeat with w in windows
    repeat with t in tabs of w
      try
        if pid of (focused terminal of t) is in ${asList} then
          set targetName to name of t
          exit repeat
        end if
      end try
    end repeat
    if targetName is not "" then exit repeat
  end repeat
end tell

if targetName is not "" then
  tell application "System Events"
    tell process "ghostty"
      try
        click menu item targetName of menu "Window" of menu bar 1
      end try
    end tell
  end tell
end if`;
}

/**
 * Spawn `osascript` to run the focus script. Detached + stdio:ignore
 * so we never block the daemon — a slow AppleScript shouldn't hold
 * up the WS message loop. Errors are swallowed because they're
 * irrelevant to the user (worst case Ghostty doesn't focus and they
 * ⌘-Tab manually).
 */
export function runGhosttyFocus(ancestorPids: number[] | undefined): void {
  const script = buildGhosttyAppleScript(ancestorPids);
  try {
    const proc = spawn("osascript", ["-e", script], {
      detached: true,
      stdio: "ignore",
    });
    proc.unref();
  } catch {
    // osascript missing or spawn failed; silently degrade.
  }
}
