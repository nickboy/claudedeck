import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAEMON_APP_NAME,
  DAEMON_BUNDLE_ID,
  type InstallOptions,
  buildDaemonInfoPlist,
  runInstall,
} from "./install";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-install-"));
  // Seed a fake statusline.sh in the test repoRoot so install's
  // copyFileSync has something to copy. Production tests run against
  // the real repo; these synthetic ones just need the file to exist.
  const fakeRepoCliSrc = join(dir, "repo", "cli", "src");
  mkdirSync(fakeRepoCliSrc, { recursive: true });
  writeFileSync(join(fakeRepoCliSrc, "statusline.sh"), "#!/bin/sh\nexit 0\n");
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
  // Critical: keep the install's project-scan inside the test fixture
  // so it can't accidentally write the fixture's tmp binDir path into
  // the real claudedeck project's settings.local.json. The bug this
  // guards against silently broke Nick's Claude Code status bar mid-
  // session — settings was patched with `/var/folders/…/T/.../bin/
  // claudedeck-statusline`, a path that vanished when the test
  // fixture cleaned up.
  cwd: dir,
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
  test("daemon installs as a .app bundle (TCC-stable identity)", async () => {
    const io = captureOutput();
    const code = await runInstall(baseOpts(), io);
    expect(code).toBe(0);
    const appBin = join(dir, "bin", DAEMON_APP_NAME, "Contents", "MacOS", "claudedeck-daemon");
    const appPlist = join(dir, "bin", DAEMON_APP_NAME, "Contents", "Info.plist");
    expect(existsSync(appBin)).toBe(true);
    expect(existsSync(appPlist)).toBe(true);
    expect(readFileSync(appPlist, "utf8")).toContain(DAEMON_BUNDLE_ID);
    expect(existsSync(join(dir, "bin", "claudedeck"))).toBe(true);
  });

  test("removes legacy flat daemon binary if present (migration)", async () => {
    // A previous install left ~/.local/bin/claudedeck-daemon as a
    // regular file. The new layout uses a .app bundle; the flat file
    // should be cleaned up so PATH searches don't surface a stale
    // ad-hoc binary.
    const binDir = join(dir, "bin");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(binDir, { recursive: true });
    const legacyPath = join(binDir, "claudedeck-daemon");
    writeFileSync(legacyPath, "#!/bin/sh\necho legacy\n", { mode: 0o755 });
    expect(existsSync(legacyPath)).toBe(true);

    const io = captureOutput();
    const code = await runInstall(baseOpts(), io);
    expect(code).toBe(0);

    // Old flat binary should be gone, new bundle binary present.
    expect(existsSync(legacyPath)).toBe(false);
    expect(
      existsSync(join(binDir, DAEMON_APP_NAME, "Contents", "MacOS", "claudedeck-daemon")),
    ).toBe(true);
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

  test("codesign targets the .app bundle (not just the inner Mach-O)", async () => {
    // CLI install writes a `bash` wrapper pointing at the source tree
    // so node-pty (a native module) can resolve through the source
    // node_modules — it does NOT compile the CLI into a binary. The
    // daemon does get compiled, but codesign signs the BUNDLE
    // directory (--deep cascades down). Signing the bundle is what
    // gives macOS a single coherent Bundle ID for TCC to track.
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
    expect(signed[0]).toContain(DAEMON_APP_NAME);
    expect(signed[0]).not.toMatch(/MacOS\/claudedeck-daemon$/);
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

describe("buildDaemonInfoPlist", () => {
  test("emits the expected bundle identifier", () => {
    const plist = buildDaemonInfoPlist();
    expect(plist).toContain(`<string>${DAEMON_BUNDLE_ID}</string>`);
  });

  test("emits CFBundleExecutable matching the on-disk binary name", () => {
    const plist = buildDaemonInfoPlist();
    expect(plist).toContain("<key>CFBundleExecutable</key>");
    expect(plist).toContain("<string>claudedeck-daemon</string>");
  });

  test("includes LSUIElement so the daemon stays out of the Dock", () => {
    expect(buildDaemonInfoPlist()).toContain("<key>LSUIElement</key>");
  });

  test("starts with a valid plist XML preamble", () => {
    const plist = buildDaemonInfoPlist();
    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(plist).toContain('plist version="1.0"');
  });
});
