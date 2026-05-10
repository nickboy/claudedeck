import { homedir } from "node:os";
import { join } from "node:path";
import { bootstrap } from "./bootstrap";

// Thin `if (import.meta.main)` wrapper. All logic lives in bootstrap.ts,
// which is fully unit-tested. Keeping this file small means we don't need
// tests for the wrapper itself — the testable surface is the exported
// bootstrap() function.

async function main(): Promise<void> {
  const configPath = process.env.CLAUDEDECK_CONFIG ?? join(homedir(), ".claudedeck", "config.toml");
  const version = process.env.CLAUDEDECK_VERSION ?? "0.1.0";

  const running = await bootstrap({ configPath, version });
  console.log(`claudedeck daemon listening on http://127.0.0.1:${running.port}`);

  // One-shot self-test: probe whether THIS process has been granted
  // macOS Accessibility access (which `tell process … click …` needs).
  //
  // Earlier we used `tell application "System Events" to UI elements
  // enabled` here, but that returns the system-wide assistive-services
  // bool — true even when the caller itself is denied. Use the more
  // specific path: `tell process "Ghostty" to count menu items` errors
  // with code -1719 ("osascript is not allowed assistive access") when
  // we lack permission, and returns a number when we have it. Probe
  // against an app that's almost always running on Nick's machine; if
  // Ghostty isn't open the script errors with a different (non-TCC)
  // code which we treat as "inconclusive" and skip the failure log.
  void (async () => {
    const { spawn } = await import("node:child_process");
    const proc = spawn(
      "osascript",
      [
        "-e",
        'tell application "System Events" to tell process "Finder" to count menu items of menu "View" of menu bar 1',
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (c) => {
      stdout += c.toString();
    });
    proc.stderr?.on("data", (c) => {
      stderr += c.toString();
    });
    proc.on("close", (code) => {
      const trimmedErr = stderr.trim();
      if (code === 0) {
        console.log("accessibility self-test: OK (System Events click is allowed)");
        return;
      }
      // -1719 is the canonical TCC denial. Any error containing
      // "assistive access" is the same condition.
      if (trimmedErr.includes("-1719") || /assistive access/i.test(trimmedErr)) {
        console.log(`accessibility self-test: DENIED — ${trimmedErr}`);
        // Pop the Accessibility pane automatically — no point making
        // the user dig through System Settings for a permission they
        // need to fix right now. Reuse the outer-scope `spawn` (we
        // imported it for the probe itself); detached so daemon
        // stays alive if `open` errors (e.g. user closed UI session).
        try {
          const panelProc = spawn(
            "open",
            ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"],
            { detached: true, stdio: "ignore" },
          );
          panelProc.unref();
        } catch {
          // best-effort; don't crash if `open` is missing
        }
        const uid = process.getuid?.() ?? 501;
        const execPath = process.execPath;
        console.log("");
        console.log("  ┌─ To fix Accessibility ─────────────────────────────────────");
        console.log("  │ 1. Add this path to the Accessibility list (just opened):");
        console.log(`  │      ${execPath}`);
        console.log(`  │    If it's already there, REMOVE it and re-add via the +`);
        console.log(`  │    button — toggle-off-on doesn't refresh the csreq cache.`);
        console.log("  │ 2. Toggle the entry ON.");
        console.log("  │ 3. Re-trigger the daemon so it picks up the grant:");
        console.log(`  │      launchctl kickstart -k gui/${uid}/com.nickboy.claudedeck`);
        console.log("  └────────────────────────────────────────────────────────────");
        return;
      }
      console.log(
        `accessibility self-test: inconclusive code=${code} stdout=${JSON.stringify(stdout.trim())} stderr=${JSON.stringify(trimmedErr)}`,
      );
    });
  })();

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`received ${signal}, shutting down`);
    await running.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // Make silent crashes visible. launchd auto-restarts the daemon on
  // exit; without these handlers an uncaught error = invisible
  // respawn cycle. stderr is redirected to ~/.claudedeck/daemon.log.
  process.on("uncaughtException", (err: Error) => {
    console.error("FATAL uncaughtException:", err.message);
    if (err.stack) console.error(err.stack);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    const msg =
      reason instanceof Error ? `${reason.message}\n${reason.stack ?? ""}` : String(reason);
    console.error("unhandledRejection:", msg);
  });
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error("claudedeck daemon failed to start:", err);
    process.exit(1);
  });
}
