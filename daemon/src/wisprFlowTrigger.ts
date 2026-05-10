import { type spawn as nodeSpawn, spawn } from "node:child_process";

/**
 * Wispr Flow's undocumented URL scheme handler. Declared in the app's
 * `Info.plist` (`CFBundleURLTypes` → `wispr-flow`) and routed through
 * the same internal function as the global hands-free hotkey (verified
 * by reading the deeplink dispatcher in `app.asar`):
 *
 *   wispr-flow://start-hands-free   → starts hands-free dictation
 *                                     (no-op when already listening)
 *   wispr-flow://stop-hands-free    → stops it (no-op when idle)
 *   wispr-flow://open               → just brings Wispr Flow forward
 *   wispr-flow://switch-mic?…       → microphone selection
 *
 * Why this path instead of synthesizing the configured hotkey:
 * macOS's WindowServer matches Carbon `RegisterEventHotKey`
 * registrations against incoming events INSIDE the WindowServer
 * process, before per-app dispatch. `CGEventPost` and AppleScript
 * `keystroke` produce events that WindowServer's
 * `CGXSenderCanSynthesizeEvents()` gate rejects as not-from-the-real-
 * keyboard, regardless of `kCGEventSourceStateID`. Hammerspoon, skhd,
 * and AeroSpace all hit the same wall — see
 * `docs/2026-05-09-wispr-flow-hotkey-research.md`.
 *
 * The deeplink path bypasses keystroke synthesis entirely: `open`
 * delivers the URL to Wispr Flow's `application(_:open:)` handler,
 * which invokes the same state-machine call the hotkey would.
 */
const WISPR_START_URL = "wispr-flow://start-hands-free";

export interface RunTriggerOptions {
  /**
   * Override the spawn implementation. Tests pass a stub so they
   * don't actually launch `open` (which would side-effect the
   * developer's machine). Defaults to `node:child_process`'s `spawn`.
   */
  spawnImpl?: typeof nodeSpawn;
}

/**
 * Trigger Wispr Flow's hands-free dictation by opening the deeplink
 * URL. Detached + unref'd so the daemon's WS message loop doesn't
 * block on `open`'s spawn time. Errors are caught and logged — a
 * spawn failure (e.g. Wispr Flow not installed and `open` errors)
 * shouldn't take down the daemon.
 *
 * Mirrors `ghosttyFocus.runJump`'s shape so the diagnostic pattern
 * (stdout/stderr captured to `~/.claudedeck/daemon.log`) is
 * consistent across daemon-side side-effects.
 */
export function runTrigger(opts: RunTriggerOptions = {}): void {
  const spawnImpl = opts.spawnImpl ?? spawn;
  try {
    const proc = spawnImpl("open", [WISPR_START_URL], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`open: ${msg}`);
    });
    proc.stderr?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`open stderr: ${msg}`);
    });
    proc.on("error", (err: Error) => {
      console.log(`open spawn error: ${err.message}`);
    });
    proc.unref();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`open spawn failed: ${message}`);
  }
}
