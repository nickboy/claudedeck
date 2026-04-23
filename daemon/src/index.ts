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
