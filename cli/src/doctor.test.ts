import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkClaudeCli,
  checkConfig,
  checkCookieConfigured,
  checkDaemonBinary,
  checkDaemonRunning,
  checkHooksInstalled,
  checkLaunchd,
  runDoctor,
} from "./doctor";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-doctor-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("checkDaemonBinary", () => {
  test("green when file exists and is executable", () => {
    const path = join(dir, "claudedeck-daemon");
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
    const result = checkDaemonBinary(path);
    expect(result.ok).toBe(true);
    expect(result.name).toBe("daemon-binary");
  });

  test("red when file is missing", () => {
    const result = checkDaemonBinary(join(dir, "missing"));
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("missing");
  });

  test("red when file exists but not executable", () => {
    const path = join(dir, "claudedeck-daemon");
    writeFileSync(path, "not executable");
    chmodSync(path, 0o644);
    const result = checkDaemonBinary(path);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("not executable");
  });
});

describe("checkDaemonRunning", () => {
  test("green when /health returns 200 {ok:true}", async () => {
    const probe = async () =>
      new Response(JSON.stringify({ ok: true, sessions: 2 }), { status: 200 });
    const result = await checkDaemonRunning({ url: "http://unused", fetch: probe });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("2 session");
  });

  test("red when fetch throws (ECONNREFUSED)", async () => {
    const probe = async () => {
      throw new Error("ECONNREFUSED");
    };
    const result = await checkDaemonRunning({ url: "http://unused", fetch: probe });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("ECONNREFUSED");
  });

  test("red when /health returns 500", async () => {
    const probe = async () => new Response("boom", { status: 500 });
    const result = await checkDaemonRunning({ url: "http://unused", fetch: probe });
    expect(result.ok).toBe(false);
  });
});

describe("checkHooksInstalled", () => {
  test("green when all 7 events have a tagged hook", () => {
    const events = [
      "SessionStart",
      "SessionEnd",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "Notification",
    ];
    const hooks = Object.fromEntries(
      events.map((e) => [
        e,
        [
          {
            matcher: "",
            hooks: [{ type: "command", command: "curl ... # claudedeck-hook" }],
          },
        ],
      ]),
    );
    const path = join(dir, "settings.local.json");
    writeFileSync(path, JSON.stringify({ hooks }));
    const result = checkHooksInstalled(path);
    expect(result.ok).toBe(true);
  });

  test("red when any event is missing our tag", () => {
    const path = join(dir, "settings.local.json");
    writeFileSync(
      path,
      JSON.stringify({
        hooks: {
          SessionStart: [
            { matcher: "", hooks: [{ type: "command", command: "echo # claudedeck-hook" }] },
          ],
        },
      }),
    );
    const result = checkHooksInstalled(path);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("SessionEnd");
  });

  test("red when settings file does not exist", () => {
    const result = checkHooksInstalled(join(dir, "missing.json"));
    expect(result.ok).toBe(false);
  });

  test("red when settings file has invalid JSON", () => {
    const path = join(dir, "settings.local.json");
    writeFileSync(path, "not json");
    const result = checkHooksInstalled(path);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("parse");
  });
});

describe("checkLaunchd", () => {
  test("green when launchctl list output contains the label", async () => {
    const fakeLaunchctl = async () => ({
      stdout: "1234\t0\tcom.nickboy.claudedeck\n",
      exitCode: 0,
    });
    const result = await checkLaunchd({
      label: "com.nickboy.claudedeck",
      launchctl: fakeLaunchctl,
    });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("1234");
  });

  test("red when label not present", async () => {
    const fakeLaunchctl = async () => ({ stdout: "other stuff", exitCode: 0 });
    const result = await checkLaunchd({
      label: "com.nickboy.claudedeck",
      launchctl: fakeLaunchctl,
    });
    expect(result.ok).toBe(false);
  });

  test("red when launchctl itself fails", async () => {
    const fakeLaunchctl = async () => ({ stdout: "", exitCode: 1 });
    const result = await checkLaunchd({
      label: "com.nickboy.claudedeck",
      launchctl: fakeLaunchctl,
    });
    expect(result.ok).toBe(false);
  });
});

describe("checkClaudeCli", () => {
  test("green when which returns a path", async () => {
    const fakeWhich = async () => ({ stdout: "/usr/local/bin/claude\n", exitCode: 0 });
    const result = await checkClaudeCli({ which: fakeWhich });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("/usr/local/bin/claude");
  });

  test("red when claude not on PATH", async () => {
    const fakeWhich = async () => ({ stdout: "", exitCode: 1 });
    const result = await checkClaudeCli({ which: fakeWhich });
    expect(result.ok).toBe(false);
  });
});

describe("checkConfig", () => {
  test("green on valid config.toml", () => {
    const path = join(dir, "config.toml");
    writeFileSync(path, '[daemon]\nhttp_host = "127.0.0.1"\nhttp_port = 9127\n');
    expect(checkConfig(path).ok).toBe(true);
  });

  test("green on missing file (defaults apply)", () => {
    expect(checkConfig(join(dir, "missing.toml")).ok).toBe(true);
  });

  test("red on invalid config", () => {
    const path = join(dir, "config.toml");
    writeFileSync(path, "[daemon]\nhttp_port = -1");
    const result = checkConfig(path);
    expect(result.ok).toBe(false);
  });
});

describe("checkCookieConfigured", () => {
  test("green when file exists with mode 0600", () => {
    const path = join(dir, "cookie");
    writeFileSync(path, "abc");
    chmodSync(path, 0o600);
    const result = checkCookieConfigured(path);
    expect(result.ok).toBe(true);
    expect(result.name).toBe("cookie-configured");
    expect(result.detail).toContain(path);
  });

  test("red when file does not exist", () => {
    const result = checkCookieConfigured(join(dir, "nope"));
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/missing/);
    expect(result.detail).toContain("cookie-set");
  });

  test("red when mode is not 0600", () => {
    const path = join(dir, "cookie");
    writeFileSync(path, "abc");
    chmodSync(path, 0o644);
    const result = checkCookieConfigured(path);
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/644/);
  });
});

describe("runDoctor", () => {
  test("runs all checks and aggregates results", async () => {
    const cookiePath = join(dir, "cookie");
    writeFileSync(cookiePath, "abc");
    chmodSync(cookiePath, 0o600);
    const results = await runDoctor({
      daemonBinaryPath: join(dir, "no-bin"),
      daemonUrl: "http://unused",
      daemonFetch: async () => new Response(JSON.stringify({ ok: true, sessions: 0 })),
      settingsPath: join(dir, "no-settings.json"),
      launchdLabel: "com.nickboy.claudedeck",
      launchctl: async () => ({ stdout: "com.nickboy.claudedeck 999 0", exitCode: 0 }),
      which: async () => ({ stdout: "/usr/local/bin/claude", exitCode: 0 }),
      configPath: join(dir, "config.toml"),
      cookiePath,
    });
    expect(results.map((r) => r.name).sort()).toEqual(
      [
        "claude-cli",
        "config",
        "cookie-configured",
        "daemon-binary",
        "daemon-running",
        "hooks-installed",
        "launchd",
      ].sort(),
    );
    // daemon-binary and hooks-installed should be red; others green.
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    expect(byName["daemon-binary"]?.ok).toBe(false);
    expect(byName["hooks-installed"]?.ok).toBe(false);
    expect(byName["daemon-running"]?.ok).toBe(true);
    expect(byName.launchd?.ok).toBe(true);
    expect(byName["claude-cli"]?.ok).toBe(true);
    expect(byName.config?.ok).toBe(true);
    expect(byName["cookie-configured"]?.ok).toBe(true);
  });
});
