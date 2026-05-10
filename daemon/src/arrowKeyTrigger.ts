import { type spawn as nodeSpawn, spawn } from "node:child_process";

/**
 * macOS virtual key codes for the four arrow keys. We currently
 * only synthesize Up / Down for Claude Code's option-list scrolling,
 * but Left/Right are trivial to wire up later if needed.
 */
export const ARROW_KEY_CODES = {
  up: 126,
  down: 125,
  left: 123,
  right: 124,
} as const;

export type ArrowDirection = keyof typeof ARROW_KEY_CODES;

export interface RunArrowOptions {
  /**
   * Override the spawn implementation. Tests inject a stub so they
   * don't actually fork osascript. Defaults to `node:child_process`'s
   * `spawn`.
   */
  spawnImpl?: typeof nodeSpawn;
}

/**
 * Synthesize an arrow keystroke into the focused app via osascript +
 * System Events. Mirrors `ghosttyFocus.runJump`'s shape (detached
 * spawn, stdout/stderr captured to daemon.log). Plain arrow keys
 * aren't registered hotkeys, so unlike Wispr Flow's Cmd+Opt+; they
 * pass straight through the OS input chain to the focused window —
 * no WindowServer hotkey filter to worry about.
 *
 * Errors (e.g. missing Accessibility permission for the daemon's
 * .app bundle) surface as `osascript: ...` lines in daemon.log with
 * the standard `-1719 osascript is not allowed assistive access`
 * message — same fix as jump-to-tab (toggle Accessibility for the
 * bundle in System Settings).
 */
export function runArrowKey(direction: ArrowDirection, opts: RunArrowOptions = {}): void {
  const keyCode = ARROW_KEY_CODES[direction];
  const script = `tell application "System Events" to key code ${keyCode}`;
  const spawnImpl = opts.spawnImpl ?? spawn;
  try {
    const proc = spawnImpl("osascript", ["-e", script], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`osascript arrow:${direction}: ${msg}`);
    });
    proc.stderr?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`osascript arrow:${direction} stderr: ${msg}`);
    });
    proc.on("error", (err: Error) => {
      console.log(`osascript arrow:${direction} spawn error: ${err.message}`);
    });
    proc.unref();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`osascript arrow:${direction} spawn failed: ${message}`);
  }
}
