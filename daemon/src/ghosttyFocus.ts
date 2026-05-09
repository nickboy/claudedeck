import { spawn } from "node:child_process";

/**
 * Where a session:jump press should land. Computed by the daemon
 * before invoking the focuser:
 *
 * - `ghostty-tab`: we know exactly which Ghostty tab to surface
 *   (the session's pty-holder linked itself via `pty-holder:link-session`
 *   and reported `ancestorPids`). Activate Ghostty + click the
 *   matching tab in the Window menu.
 *
 * - `ghostty-bare`: the session is running in *some* Ghostty tab
 *   (a pty-holder for its cwd is registered) but we couldn't
 *   identify which one — typically `claudedeck claude --resume`
 *   where claude appended to an existing jsonl rather than
 *   creating one, so the watcher couldn't auto-link. Activate
 *   Ghostty without picking a tab; user lands on whatever was
 *   last frontmost.
 *
 * - `claude-app`: no pty-holder for the session's cwd. Almost
 *   certainly a Claude.app desktop conversation (or a session
 *   started outside `claudedeck claude`). Activate Claude.app —
 *   user lands on the last-active conversation, which is what
 *   they were working on.
 */
export type JumpTarget =
  | { kind: "ghostty-tab"; ancestorPids: number[] }
  | { kind: "ghostty-bare" }
  | { kind: "claude-app" };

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
  switch (target.kind) {
    case "claude-app":
      return 'tell application "Claude" to activate';
    case "ghostty-bare":
      return 'tell application "Ghostty" to activate';
    case "ghostty-tab": {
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
  }
}

/**
 * Spawn `osascript` to run the focus script. Detached + stdio:ignore
 * so we never block the daemon — a slow AppleScript shouldn't hold
 * up the WS message loop. Errors are swallowed because they're
 * irrelevant to the user (worst case the wrong app has focus and
 * they ⌘-Tab manually).
 */
export function runJump(target: JumpTarget): void {
  const script = buildAppleScript(target);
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
