import { spawn } from "node:child_process";

/**
 * Where a session:jump press should land. Always Ghostty — ClaudeDeck
 * only manages Ghostty terminal sessions. Slots for non-Ghostty
 * sessions (Claude.app desktop conversations) are filtered client-
 * side by the plugin so they never reach this code.
 *
 * - `ghostty-tab` with non-empty `ancestorPids`: activate Ghostty +
 *   click the matching tab in the Window menu (pid match against
 *   `focused terminal` of each tab).
 *
 * - `ghostty-tab` with empty `ancestorPids`: bare activate, no tab
 *   pick. Fallback for the rare case the daemon dispatched a jump
 *   for a slot that lost its linkage between display and press.
 */
export type JumpTarget = { kind: "ghostty-tab"; ancestorPids: number[] };

/**
 * Build the AppleScript for a given jump target.
 *
 * Pure / synchronous — tests assert on the script shape; runtime
 * (`runJump`) hands the same string to `osascript -e`.
 *
 * Why match Ghostty tabs by pid list rather than title: titles get
 * clobbered by OMZ termsupport.zsh and by Claude itself (verified —
 * see `docs/2026-04-21-jump-to-tab-feasibility.md` §6.0). And why a
 * pid LIST rather than a single shellPid: Ghostty reports the
 * foreground process group leader, which can be ptyRunner / bun /
 * bash / zsh depending on what's running. We send all of them and
 * AS matches whichever one Ghostty has cached for that tab.
 *
 * Why click via System Events instead of `set selected tab`:
 * Ghostty's AS dictionary makes `selected tab` of window READ-ONLY
 * (verified — `set selected tab of window to t` errors with
 * -10006 "Can't set"). Clicking the matching menu item in the
 * Window menu is the only way to programmatically pick a tab.
 */
export function buildAppleScript(target: JumpTarget): string {
  const validPids = target.ancestorPids.filter((p) => Number.isInteger(p) && p > 0);
  if (validPids.length === 0) {
    return 'tell application "Ghostty" to activate';
  }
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

if targetName is "" then
  return "no match"
end if

-- Wait for Ghostty to actually become frontmost before clicking
-- its menu. \`activate\` returns immediately; AppKit may take a few
-- frames to focus the app, and clicking the Window menu before
-- then hits a stale UI tree (silent no-op even though SE is
-- accessible). 200ms covers a slow-switch worst case.
delay 0.2
tell application "System Events"
  tell process "ghostty"
    try
      click menu item targetName of menu "Window" of menu bar 1
      return "click ok: " & targetName
    on error errMsg number errNum
      return "click error " & errNum & ": " & errMsg
    end try
  end tell
end tell`;
}

/**
 * Spawn `osascript` to run the focus script. Detached so a slow
 * AppleScript can't block the WS message loop, but we DO capture
 * stderr — silent failures here used to hide real config problems
 * (most commonly: macOS Accessibility permission missing for the
 * daemon binary, which prevents the System Events click from
 * working). Stderr lines go to console.log so the user has a
 * paper trail.
 */
export function runJump(target: JumpTarget): void {
  const script = buildAppleScript(target);
  try {
    const proc = spawn("osascript", ["-e", script], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`osascript: ${msg}`);
    });
    proc.stderr?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`osascript stderr: ${msg}`);
    });
    proc.on("error", (err) => {
      console.log(`osascript spawn error: ${err.message}`);
    });
    proc.unref();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`osascript spawn failed: ${message}`);
  }
}
