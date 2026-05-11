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
    const running = await bootstrap({
      configPath,
      version: "t1",
      port: 0,
      plan: { enable: false },
      statuslineHeal: { enable: false },
    });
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
    const running = await bootstrap({
      configPath,
      version: "t2",
      port: 0,
      plan: { enable: false },
      statuslineHeal: { enable: false },
    });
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
      plan: { enable: false },
      statuslineHeal: { enable: false },
    });
    expect(running.port).toBeGreaterThan(0);
    await running.shutdown();
  });

  test("shutdown is idempotent", async () => {
    const running = await bootstrap({
      configPath: join(dir, "missing.toml"),
      port: 0,
      plan: { enable: false },
      statuslineHeal: { enable: false },
    });
    await running.shutdown();
    await running.shutdown();
    // If no throw, we're good.
    expect(true).toBe(true);
  });

  test("plan disabled → no planPoller instantiated", async () => {
    const running = await bootstrap({
      configPath: join(dir, "missing.toml"),
      port: 0,
      plan: { enable: false },
      statuslineHeal: { enable: false },
    });
    expect(running.planPoller).toBeUndefined();
    await running.shutdown();
  });

  test("plan enabled with injected fetcher → WebSocket receives plan:update", async () => {
    // No cookie-file dependency anymore — the poller just starts.
    const running = await bootstrap({
      configPath: join(dir, "missing.toml"),
      port: 0,
      plan: {
        enable: true,
        // Short interval so the WS (connected after start()) still catches a
        // poll within the test window. The initial immediate poll fires
        // before the WS opens, which is realistic — new subscribers only see
        // events from the time they connect onward.
        intervalMs: 25,
        fetcher: async () => ({
          metrics: [
            { key: "fiveHour", label: "5h session", percentUsed: 10, resetAt: null },
            { key: "sevenDay", label: "Weekly all", percentUsed: 20, resetAt: null },
            { key: "extraUsage", label: "Weekly Sonnet", percentUsed: 30, resetAt: null },
            { key: "extraUsage", label: "Weekly Design", percentUsed: 40, resetAt: null },
            { key: "extraUsage", label: "Daily routines", percentUsed: 50, resetAt: null },
          ],
          fetchedAt: 111,
        }),
      },
      statuslineHeal: { enable: false },
    });

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ws`);
      const messages: string[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", reject, { once: true });
      });
      ws.addEventListener("message", (e) => messages.push(String(e.data)));
      // Wait long enough for at least one interval tick to hit the WS.
      await new Promise((r) => setTimeout(r, 100));
      const planMessages = messages
        .map((m) => JSON.parse(m) as { type: string })
        .filter((m) => m.type === "plan:update");
      expect(planMessages.length).toBeGreaterThanOrEqual(1);
      ws.close();
    } finally {
      await running.shutdown();
    }
  });

  test("plan fetcher returning error broadcasts plan:error on WebSocket", async () => {
    const running = await bootstrap({
      configPath: join(dir, "missing.toml"),
      port: 0,
      plan: {
        enable: true,
        intervalMs: 25,
        fetcher: async () => ({ error: "bad things" }),
      },
      statuslineHeal: { enable: false },
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ws`);
      const messages: string[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", reject, { once: true });
      });
      ws.addEventListener("message", (e) => messages.push(String(e.data)));
      await new Promise((r) => setTimeout(r, 100));
      const planErrors = messages
        .map((m) => JSON.parse(m) as { type: string; reason?: string })
        .filter((m) => m.type === "plan:error");
      expect(planErrors.length).toBeGreaterThanOrEqual(1);
      expect(planErrors[0]?.reason).toBe("bad things");
      ws.close();
    } finally {
      await running.shutdown();
    }
  });

  test("statuslineHeal runs by default and calls the injected installer", async () => {
    const installerCalls: Array<{ scriptPath: string }> = [];
    const running = await bootstrap({
      configPath: join(dir, "missing.toml"),
      port: 0,
      plan: { enable: false },
      statuslineHeal: {
        scriptPath: "/test/claudedeck-statusline",
        installer: (scriptPath) => {
          installerCalls.push({ scriptPath });
          return { patched: 0, skipped: 0 };
        },
      },
    });
    expect(installerCalls).toEqual([{ scriptPath: "/test/claudedeck-statusline" }]);
    await running.shutdown();
  });

  test("statuslineHeal.enable=false skips the scan entirely", async () => {
    let invoked = false;
    const running = await bootstrap({
      configPath: join(dir, "missing.toml"),
      port: 0,
      plan: { enable: false },
      statuslineHeal: {
        enable: false,
        installer: () => {
          invoked = true;
          return { patched: 0, skipped: 0 };
        },
      },
    });
    expect(invoked).toBe(false);
    await running.shutdown();
  });
});
