import { type spawn as nodeSpawn, spawn } from "node:child_process";

/**
 * Build the AppleScript that synthesizes a single keystroke at the
 * given macOS key code. Used by the Stream Deck Wispr Flow action to
 * trigger Wispr's global hotkey listener (the user must have Wispr
 * Flow's hands-free dictation hotkey set to the matching key — F19
 * by default; see README §Voice input).
 *
 * Mirrors the shape of `ghosttyFocus.buildAppleScript`: pure /
 * synchronous so tests assert on the script string, with a try/on
 * error block so a missing Accessibility grant surfaces as a
 * captured stdout line (`osascript: key code error -1719: …`)
 * rather than a silent failure.
 *
 * Why we don't reuse `keystroke` with modifiers: the user's chosen
 * dictation key is most often F19, which has no character — only
 * `key code` reaches it. Hardcoding `key code` also keeps the
 * builder identical for any user override (F18 = 79, F20 = 90, etc).
 */
export function buildAppleScript(keyCode: number): string {
  if (!Number.isInteger(keyCode) || keyCode <= 0) {
    throw new Error(`key code must be a positive integer (got ${keyCode})`);
  }
  return `tell application "System Events"
  try
    key code ${keyCode}
    return "key code ${keyCode} sent"
  on error errMsg number errNum
    return "key code ${keyCode} error " & errNum & ": " & errMsg
  end try
end tell`;
}

export interface RunTriggerOptions {
  /**
   * Override the spawn implementation. Tests pass a stub so they
   * don't actually fork osascript. Defaults to `node:child_process`'s
   * `spawn`.
   */
  spawnImpl?: typeof nodeSpawn;
}

/**
 * Spawn `osascript` to run the built script. Detached + unref'd so a
 * slow AppleScript can't block the WS message loop, but stdout and
 * stderr are captured and logged to console so failures (most often:
 * Accessibility grant missing on the daemon's `.app` bundle) leave
 * a paper trail in `~/.claudedeck/daemon.log`.
 *
 * Mirrors `ghosttyFocus.runJump` 1:1. Try/catch around the spawn
 * itself so a missing osascript binary doesn't take down the WS
 * handler (worst case: silent no-op + one log line).
 */
export function runTrigger(keyCode: number, opts: RunTriggerOptions = {}): void {
  const script = buildAppleScript(keyCode);
  const spawnImpl = opts.spawnImpl ?? spawn;
  try {
    const proc = spawnImpl("osascript", ["-e", script], {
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
    proc.on("error", (err: Error) => {
      console.log(`osascript spawn error: ${err.message}`);
    });
    proc.unref();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`osascript spawn failed: ${message}`);
  }
}
