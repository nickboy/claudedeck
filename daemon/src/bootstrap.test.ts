import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap } from "./bootstrap";

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-bootstrap-"));
  configPath = join(dir, "config.toml");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("bootstrap", () => {
  test("returns a shutdown handle and a reachable server", async () => {
    writeFileSync(
      configPath,
      `[daemon]
http_host = "127.0.0.1"
http_port = 9127
`,
    );
    // Port override wins over config so tests don't collide with a running daemon on 9127.
    const running = await bootstrap({ configPath, version: "t1", port: 0 });
    expect(running.port).toBeGreaterThan(0);

    const res = await fetch(`http://127.0.0.1:${running.port}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; sessions: number };
    expect(body.ok).toBe(true);
    expect(body.sessions).toBe(0);

    await running.shutdown();
  });

  test("health survives a hook POST", async () => {
    writeFileSync(configPath, `[daemon]\nhttp_host = "127.0.0.1"\nhttp_port = 9127\n`);
    const running = await bootstrap({ configPath, version: "t2", port: 0 });
    await fetch(`http://127.0.0.1:${running.port}/hooks/SessionStart`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "s1", cwd: "/tmp" }),
    });
    const res = await fetch(`http://127.0.0.1:${running.port}/health`);
    const body = (await res.json()) as { sessions: number };
    expect(body.sessions).toBe(1);
    await running.shutdown();
  });

  test("uses defaults when config file is missing", async () => {
    const running = await bootstrap({
      configPath: join(dir, "no-such-file.toml"),
      port: 0, // override to avoid binding to 9127 in tests
    });
    expect(running.port).toBeGreaterThan(0);
    await running.shutdown();
  });

  test("shutdown is idempotent", async () => {
    const running = await bootstrap({ configPath: join(dir, "missing.toml"), port: 0 });
    await running.shutdown();
    await running.shutdown();
    // If no throw, we're good.
    expect(true).toBe(true);
  });
});
