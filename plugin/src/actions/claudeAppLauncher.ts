import { spawn } from "node:child_process";

/**
 * Pure renderer for the "Open Claude.app" launcher key. No state — the
 * key always shows the same title, so there's nothing to compute. Kept
 * as a plain function for symmetry with the other action modules and
 * so the title text lives in one place.
 */
export function renderClaudeAppLauncher(): { title: string } {
  return { title: "Claude\napp" };
}

/**
 * Side-effect: bring `Claude.app` (Anthropic's chat app) to the
 * foreground. Used for the dedicated launcher Stream Deck key —
 * separate from session slots so the user can always jump to the
 * desktop chat regardless of what session is selected.
 *
 * `osascript` is detached + stdio:ignore so the spawn never blocks
 * the plugin's onKeyDown. Failures are silently swallowed (the user
 * sees that nothing happened; cheaper than a brittle alert path).
 */
export function activateClaudeApp(): void {
  try {
    const proc = spawn("osascript", ["-e", 'tell application "Claude" to activate'], {
      detached: true,
      stdio: "ignore",
    });
    proc.unref();
  } catch {
    // osascript missing or spawn failed; silently degrade.
  }
}
