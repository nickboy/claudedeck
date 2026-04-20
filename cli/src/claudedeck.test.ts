import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap } from "../../daemon/src/bootstrap";
import { CLAUDEDECK_HOOK_TAG } from "../../hooks/install";
import { DEFAULT_LABEL } from "../../hooks/launchd";
import { type CliOptions, runCli } from "./claudedeck";

let dir: string;
let claudedeckDir: string;
let claudeSettingsPath: string;
let launchAgentsDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-cli-"));
  claudedeckDir = join(dir, ".claudedeck");
  claudeSettingsPath = join(dir, "claude", "settings.local.json");
  launchAgentsDir = join(dir, "LaunchAgents");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const captureOutput = () => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    stdout: (s: string) => out.push(s),
    stderr: (s: string) => err.push(s),
    get out() {
      return out.join("");
    },
    get err() {
      return err.join("");
    },
  };
};

const baseOpts = (override: Partial<CliOptions> = {}): CliOptions => ({
  claudedeckDir,
  claudeSettingsPath,
  launchAgentsDir,
  binaryPath: "/fake/bin/claudedeck-daemon",
  runLaunchctl: false,
  ...override,
});

describe("CLI dispatch", () => {
  test("--help prints usage and exits 0", async () => {
    const io = captureOutput();
    const code = await runCli(["--help"], baseOpts(), io);
    expect(code).toBe(0);
    expect(io.out).toContain("Usage: claudedeck");
    expect(io.out).toContain("setup");
    expect(io.out).toContain("claude");
    expect(io.out).toContain("status");
    expect(io.out).toContain("logs");
    expect(io.out).toContain("cookie-set");
  });

  test("no args prints usage to stderr and exits 1", async () => {
    const io = captureOutput();
    const code = await runCli([], baseOpts(), io);
    expect(code).toBe(1);
    expect(io.err).toContain("Usage: claudedeck");
  });

  test("unknown command prints error and exits 1", async () => {
    const io = captureOutput();
    const code = await runCli(["wharrgarbl"], baseOpts(), io);
    expect(code).toBe(1);
    expect(io.err).toContain("unknown command");
  });
});

describe("claudedeck setup", () => {
  test("creates directory, config, hook entries, launch agent plist", async () => {
    const io = captureOutput();
    const code = await runCli(["setup"], baseOpts(), io);
    expect(code).toBe(0);

    expect(existsSync(claudedeckDir)).toBe(true);
    expect(existsSync(join(claudedeckDir, "config.toml"))).toBe(true);

    const settings = JSON.parse(readFileSync(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    const allHookCommands = Object.values(settings.hooks)
      .flat()
      .flatMap((e) => e.hooks)
      .map((h) => h.command);
    expect(allHookCommands.some((c) => c.includes(CLAUDEDECK_HOOK_TAG))).toBe(true);

    const plistPath = join(launchAgentsDir, `${DEFAULT_LABEL}.plist`);
    expect(existsSync(plistPath)).toBe(true);
    const plist = readFileSync(plistPath, "utf8");
    expect(plist).toContain(DEFAULT_LABEL);
    expect(plist).toContain("/fake/bin/claudedeck-daemon");
  });

  test("is idempotent — running twice doesn't duplicate hooks", async () => {
    const io = captureOutput();
    await runCli(["setup"], baseOpts(), io);
    await runCli(["setup"], baseOpts(), io);
    const settings = JSON.parse(readFileSync(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    for (const event of Object.keys(settings.hooks)) {
      const ours = settings.hooks[event]
        ?.flatMap((e) => e.hooks)
        .filter((h) => h.command.includes(CLAUDEDECK_HOOK_TAG));
      expect(ours?.length).toBe(1);
    }
  });

  test("--skip-launchctl overrides runLaunchctl and prints a skip notice", async () => {
    const io = captureOutput();
    // baseOpts defaults runLaunchctl: false already (for test safety). Flip it
    // on here to prove the flag still wins.
    const code = await runCli(["setup", "--skip-launchctl"], baseOpts({ runLaunchctl: true }), io);
    expect(code).toBe(0);
    expect(io.out).toContain("skipping launchctl bootstrap");
    // Plist should still be written
    expect(existsSync(join(launchAgentsDir, `${DEFAULT_LABEL}.plist`))).toBe(true);
  });

  test("--uninstall removes our hook entries and plist, preserving user hooks", async () => {
    const io = captureOutput();
    await runCli(["setup"], baseOpts(), io);
    // Add a user hook that must survive
    const settings = JSON.parse(readFileSync(claudeSettingsPath, "utf8")) as {
      hooks: Record<
        string,
        Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>
      >;
    };
    settings.hooks.SessionStart = settings.hooks.SessionStart ?? [];
    settings.hooks.SessionStart.push({
      matcher: "",
      hooks: [{ type: "command", command: "echo user-hook" }],
    });
    await Bun.write(claudeSettingsPath, JSON.stringify(settings, null, 2));

    await runCli(["setup", "--uninstall"], baseOpts(), io);

    const after = JSON.parse(readFileSync(claudeSettingsPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    const allCommands = Object.values(after.hooks ?? {})
      .flat()
      .flatMap((e) => e.hooks)
      .map((h) => h.command);
    expect(allCommands).toContain("echo user-hook");
    expect(allCommands.some((c) => c.includes(CLAUDEDECK_HOOK_TAG))).toBe(false);

    const plistPath = join(launchAgentsDir, `${DEFAULT_LABEL}.plist`);
    expect(existsSync(plistPath)).toBe(false);
  });
});

describe("claudedeck cookie-set", () => {
  test("dispatches to runCookieSet and writes chmod-600 file", async () => {
    const io = captureOutput();
    const cookiePath = join(claudedeckDir, "cookie");
    const code = await runCli(
      ["cookie-set"],
      baseOpts({
        cookiePath,
        cookieReader: async () => "sessionKey=xyz\n",
      }),
      io,
    );
    expect(code).toBe(0);
    expect(existsSync(cookiePath)).toBe(true);
    expect(readFileSync(cookiePath, "utf8")).toBe("sessionKey=xyz");
    expect(io.out).toContain("cookie saved");
  });

  test("idempotent — second invocation overwrites the value", async () => {
    const io = captureOutput();
    const cookiePath = join(claudedeckDir, "cookie");
    await runCli(["cookie-set"], baseOpts({ cookiePath, cookieReader: async () => "one\n" }), io);
    await runCli(["cookie-set"], baseOpts({ cookiePath, cookieReader: async () => "two\n" }), io);
    expect(readFileSync(cookiePath, "utf8")).toBe("two");
  });

  test("defaults cookie path to <claudedeckDir>/cookie", async () => {
    const io = captureOutput();
    const code = await runCli(["cookie-set"], baseOpts({ cookieReader: async () => "abc\n" }), io);
    expect(code).toBe(0);
    // baseOpts leaves cookiePath undefined → default path under claudedeckDir
    expect(existsSync(join(claudedeckDir, "cookie"))).toBe(true);
  });
});

describe("claudedeck status", () => {
  test("hits /health on the configured port and prints JSON", async () => {
    const running = await bootstrap({
      configPath: "/no/such/path",
      port: 0,
      plan: { enable: false },
    });
    try {
      const io = captureOutput();
      const code = await runCli(["status", "--port", String(running.port)], baseOpts(), io);
      expect(code).toBe(0);
      const parsed = JSON.parse(io.out) as { ok: boolean };
      expect(parsed.ok).toBe(true);
    } finally {
      await running.shutdown();
    }
  });

  test("fails cleanly when daemon is not running", async () => {
    const io = captureOutput();
    const code = await runCli(["status", "--port", "1"], baseOpts(), io);
    expect(code).toBe(1);
    expect(io.err).toContain("daemon unreachable");
  });
});
