import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InstallOptions, runInstall } from "./install";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-install-"));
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

const baseOpts = (override: Partial<InstallOptions> = {}): InstallOptions => ({
  repoRoot: join(dir, "repo"),
  binDir: join(dir, "bin"),
  claudedeckDir: join(dir, ".claudedeck"),
  claudeSettingsPath: join(dir, "claude", "settings.local.json"),
  launchAgentsDir: join(dir, "LaunchAgents"),
  skipLaunchctl: true,
  // Fake compiler so tests don't invoke bun build.
  compiler: async (_entry: string, outfile: string) => {
    await Bun.write(outfile, "#!/bin/sh\necho stub\n");
    return 0;
  },
  // Fake codesigner so tests don't invoke the real `codesign`.
  codesigner: async (_path: string) => 0,
  // Fake doctor so we don't hit a real daemon.
  doctor: async () => [
    { name: "daemon-binary", ok: true, detail: "stub" },
    { name: "hooks-installed", ok: true, detail: "stub" },
  ],
  ...override,
});

describe("runInstall", () => {
  test("compiles both binaries and writes them executable", async () => {
    const io = captureOutput();
    const code = await runInstall(baseOpts(), io);
    expect(code).toBe(0);
    expect(existsSync(join(dir, "bin", "claudedeck-daemon"))).toBe(true);
    expect(existsSync(join(dir, "bin", "claudedeck"))).toBe(true);
  });

  test("runs setup: installs hooks and writes plist", async () => {
    const io = captureOutput();
    await runInstall(baseOpts(), io);
    expect(existsSync(join(dir, "claude", "settings.local.json"))).toBe(true);
    expect(existsSync(join(dir, ".claudedeck", "config.toml"))).toBe(true);
    const plist = join(dir, "LaunchAgents", "com.nickboy.claudedeck.plist");
    expect(existsSync(plist)).toBe(true);
    expect(readFileSync(plist, "utf8")).toContain("com.nickboy.claudedeck");
  });

  test("prints doctor table at the end", async () => {
    const io = captureOutput();
    await runInstall(baseOpts(), io);
    expect(io.out).toContain("✓");
    expect(io.out).toContain("daemon-binary");
  });

  test("returns non-zero when any doctor check is red", async () => {
    const io = captureOutput();
    const code = await runInstall(
      baseOpts({
        doctor: async () => [
          { name: "daemon-binary", ok: true, detail: "stub" },
          { name: "daemon-running", ok: false, detail: "ECONNREFUSED" },
        ],
      }),
      io,
    );
    expect(code).toBe(1);
  });

  test("compiler failure propagates as non-zero exit", async () => {
    const io = captureOutput();
    const code = await runInstall(baseOpts({ compiler: async () => 42 }), io);
    expect(code).toBe(1);
    expect(io.err).toContain("compile failed");
  });

  test("codesign is invoked only for the daemon (cli is a shell wrapper)", async () => {
    // CLI install writes a `bash` wrapper pointing at the source tree
    // so node-pty (a native module) can resolve through the source
    // node_modules — it does NOT compile the CLI into a binary. Only
    // the daemon gets compiled + codesigned.
    const io = captureOutput();
    const signed: string[] = [];
    const code = await runInstall(
      baseOpts({
        codesigner: async (path: string) => {
          signed.push(path);
          return 0;
        },
      }),
      io,
    );
    expect(code).toBe(0);
    expect(signed).toHaveLength(1);
    expect(signed[0]).toContain("claudedeck-daemon");
  });

  test("codesign failure aborts install with non-zero exit", async () => {
    const io = captureOutput();
    const code = await runInstall(
      baseOpts({
        codesigner: async () => 3,
      }),
      io,
    );
    expect(code).toBe(1);
    expect(io.err).toContain("codesign");
  });

  test("bin directory is created if missing", async () => {
    const io = captureOutput();
    await runInstall(baseOpts({ binDir: join(dir, "deep", "path", "bin") }), io);
    expect(existsSync(join(dir, "deep", "path", "bin", "claudedeck"))).toBe(true);
  });

  test("skipLaunchctl prevents launchctl invocation (no crash when binary is absent)", async () => {
    const io = captureOutput();
    let launchctlCalled = false;
    const code = await runInstall(
      baseOpts({
        skipLaunchctl: true,
        launchctl: async () => {
          launchctlCalled = true;
          return { stdout: "", exitCode: 0 };
        },
      }),
      io,
    );
    expect(code).toBe(0);
    expect(launchctlCalled).toBe(false);
  });

  test("without skipLaunchctl, runs launchctl bootstrap after writing plist", async () => {
    const io = captureOutput();
    const calls: Array<readonly string[]> = [];
    await runInstall(
      baseOpts({
        skipLaunchctl: false,
        launchctl: async (args) => {
          calls.push(args);
          return { stdout: "", exitCode: 0 };
        },
      }),
      io,
    );
    expect(calls.length).toBe(1);
    expect(calls[0]?.[0]).toBe("bootstrap");
  });
});
