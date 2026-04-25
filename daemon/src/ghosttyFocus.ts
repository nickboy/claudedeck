import { spawn } from "node:child_process";

/**
 * Build the AppleScript that activates Ghostty.app and (optionally)
 * selects the tab whose `focused terminal`'s pid equals `shellPid`.
 *
 * Pure / synchronous — exposed so tests can assert the script shape
 * without forking osascript. The runtime path (`runGhosttyFocus`)
 * just hands this string to `osascript -e`.
 *
 * Why we match by pid instead of OSC 2 title: Nick's zsh setup loads
 * OMZ termsupport.zsh which overwrites the window title every prompt
 * redraw; Claude itself also sets the title to its session indicator.
 * Title-tagging is unreliable. PID matching is unaffected by either
 * because Ghostty's AS dictionary reports the controlling shell's
 * actual process id directly. See `docs/2026-04-21-jump-to-tab-feasibility.md`
 * and option-x-a-plan.md §6.0 for the spike write-up.
 */
export function buildGhosttyAppleScript(shellPid: number | undefined): string {
  if (!shellPid || shellPid <= 0) {
    return 'tell application "Ghostty" to activate';
  }
  // Ghostty's tab object exposes `focused terminal` whose `pid` is
  // the controlling shell (zsh/bash) Ghostty spawned. `selected: true`
  // on the matching tab pulls it to the front. No-op when no tab
  // matches — caller's `activate` already brought Ghostty forward.
  return `tell application "Ghostty"
  activate
  repeat with w in windows
    repeat with t in tabs of w
      if pid of (focused terminal of t) is ${shellPid} then
        set selected of t to true
        return
      end if
    end repeat
  end repeat
end tell`;
}

/**
 * Spawn `osascript` to run the focus script. Detached + stdio:ignore
 * so we never block the daemon — a slow AppleScript shouldn't hold
 * up the WS message loop. Errors are swallowed because they're
 * irrelevant to the user (worst case Ghostty doesn't focus and they
 * ⌘-Tab manually).
 */
export function runGhosttyFocus(shellPid: number | undefined): void {
  const script = buildGhosttyAppleScript(shellPid);
  try {
    const proc = spawn("osascript", ["-e", script], {
      detached: true,
      stdio: "ignore",
    });
    // Don't keep the daemon process alive for this child.
    proc.unref();
  } catch {
    // osascript missing or spawn failed; silently degrade.
  }
}
