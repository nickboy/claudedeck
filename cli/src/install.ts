import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { installHooks, installStatusLineForProjects } from "../../hooks/install";
import { DEFAULT_LABEL, writeLaunchAgentPlist } from "../../hooks/launchd";
import type { CliIO } from "./claudedeck";
import { type DoctorResult, formatDoctor } from "./doctor";

/**
 * Stable bundle identifier for the daemon's `.app` wrapper. macOS TCC
 * (Privacy & Security → Accessibility) keys grants by this identifier
 * (preferred) and the path. Hard-coded so rebuilds keep the same
 * identity and the user's Accessibility grant persists across them.
 */
export const DAEMON_BUNDLE_ID = "com.nickboy.claudedeck.daemon";

/** The .app bundle directory name under binDir. */
export const DAEMON_APP_NAME = "ClaudeDeckDaemon.app";

/**
 * Common Name on the user's self-signed code-signing cert in
 * Keychain Access. When present, install signs with this cert
 * instead of ad-hoc. The cert's stable identity in the user's
 * Keychain means the daemon's csreq (designated requirement) is
 * also stable across rebuilds — so macOS TCC's Accessibility
 * grant survives `./install.sh` re-runs.
 *
 * Without this cert, ad-hoc signing pins the csreq to the
 * binary's cdhash, which changes every rebuild → TCC grant resets
 * → user has to re-grant after every install. See
 * `docs/2026-05-10-codesign-tcc-persistence.md` for the cert
 * creation walkthrough.
 *
 * Pattern borrowed from yabai / skhd / AeroSpace — all use the
 * same "self-signed Keychain cert" workaround for ad-hoc daemons
 * that need persistent TCC grants without enrolling in the Apple
 * Developer Program.
 */
export const SIGNING_CERT_NAME = "ClaudeDeck Code Signing";

/**
 * Probe `security find-identity` for our cert. Returns the cert
 * common name when found (caller passes it to `codesign --sign`),
 * or `null` for the ad-hoc fallback.
 *
 * Note: we deliberately *do not* pass `-v` (valid-identities-only).
 * Self-signed roots are marked `CSSMERR_TP_NOT_TRUSTED` by macOS
 * unless the user explicitly toggles "Always Trust" for code
 * signing in Keychain Access — but **codesign itself happily uses
 * an untrusted identity to sign** (it produces a signature; only
 * verification of someone else's signature requires trust). Asking
 * the user to dig into Keychain Access trust settings for no
 * functional gain would defeat the "3-minute one-time setup"
 * pitch in `docs/2026-05-10-codesign-tcc-persistence.md`.
 *
 * `-p codesigning` is still needed to filter to certs with the
 * Code Signing extended key usage so we don't accidentally pick up
 * an unrelated cert that happens to share the name.
 */
export async function findSigningCert(): Promise<string | null> {
  try {
    const proc = Bun.spawn(["security", "find-identity", "-p", "codesigning"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out.includes(SIGNING_CERT_NAME) ? SIGNING_CERT_NAME : null;
  } catch {
    // `security` missing or refused — surface ad-hoc fallback rather
    // than crashing the install.
    return null;
  }
}

export type Compiler = (entry: string, outfile: string) => Promise<number>;
export type Codesigner = (path: string) => Promise<number>;
export type Launchctl = (args: readonly string[]) => Promise<{ stdout: string; exitCode: number }>;

export interface InstallOptions {
  repoRoot: string;
  binDir: string;
  claudedeckDir: string;
  claudeSettingsPath: string;
  launchAgentsDir: string;
  skipLaunchctl: boolean;
  port?: number;
  /**
   * Working directory used as one of the project-scan roots for the
   * statusLine auto-patch. Defaults to `process.cwd()` so production
   * `./install.sh` patches the project the user invoked it from.
   * Unit tests pass their fixture tmp dir to avoid the install
   * accidentally writing test-fixture paths into the real claudedeck
   * project's `.claude/settings.local.json` (which has bitten us once
   * already — the test fixture's `binDir` is a `/var/folders/.../T/…`
   * path that disappears after the test cleans up, but the patched
   * settings file outlived it and silently broke the user's status
   * bar).
   */
  cwd?: string;
  /** Injection: in production spawns `bun build --compile`, in tests writes a stub. */
  compiler?: Compiler;
  /**
   * Injection: in production ad-hoc codesigns the compiled binary.
   * Required on macOS Apple Silicon because unsigned ARM64 executables
   * are SIGKILL'd at exec time, and Bun 1.3.12's built-in signing is
   * broken (truncated signature, see oven-sh/bun#29120). Env var
   * BUN_NO_CODESIGN_MACHO_BINARY=1 disables Bun's broken signer so
   * ours doesn't collide.
   */
  codesigner?: Codesigner;
  /** Injection: in production spawns `launchctl`. */
  launchctl?: Launchctl;
  /** Injection: in production runs `runDoctor`. */
  doctor?: () => Promise<DoctorResult[]>;
}

const defaultCompiler: Compiler = async (entry, outfile) => {
  const proc = Bun.spawn(
    ["bun", "build", "--compile", "--target=bun-darwin-arm64", entry, "--outfile", outfile],
    {
      stdout: "pipe",
      stderr: "pipe",
      // Disable Bun 1.3.12's broken auto-signing — we'll codesign ourselves
      // afterwards. See oven-sh/bun#29120.
      env: { ...process.env, BUN_NO_CODESIGN_MACHO_BINARY: "1" },
    },
  );
  return await proc.exited;
};

const defaultCodesigner: Codesigner = async (path) => {
  // Prefer the user's self-signed Keychain cert when present — the
  // csreq it produces is stable across rebuilds so TCC grants
  // (Accessibility) survive `./install.sh` re-runs. Ad-hoc fallback
  // pins csreq to cdhash, which changes every build and forces
  // re-grant. `--identifier` is set unconditionally; it survives
  // the rebuild on the cert path and is harmless on the ad-hoc path.
  const cert = await findSigningCert();
  const signArg = cert ?? "-";
  const proc = Bun.spawn(
    ["codesign", "--sign", signArg, "--force", "--deep", "--identifier", DAEMON_BUNDLE_ID, path],
    { stdout: "pipe", stderr: "pipe" },
  );
  return await proc.exited;
};

/**
 * Generate the daemon `.app/Contents/Info.plist`. LSUIElement keeps the
 * binary out of the Dock; LSBackgroundOnly keeps it from showing in the
 * Force-Quit list. CFBundleIdentifier matches DAEMON_BUNDLE_ID so TCC
 * can persist Accessibility grants across rebuilds.
 */
export function buildDaemonInfoPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>claudedeck-daemon</string>
  <key>CFBundleIdentifier</key>
  <string>${DAEMON_BUNDLE_ID}</string>
  <key>CFBundleName</key>
  <string>ClaudeDeck Daemon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleVersion</key>
  <string>0.1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>LSBackgroundOnly</key>
  <true/>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
</dict>
</plist>
`;
}

const defaultLaunchctl: Launchctl = async (args) => {
  const proc = Bun.spawn(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  return { stdout, exitCode };
};

export async function runInstall(opts: InstallOptions, io: CliIO): Promise<number> {
  const compile = opts.compiler ?? defaultCompiler;
  const codesign = opts.codesigner ?? defaultCodesigner;
  const launchctl = opts.launchctl ?? defaultLaunchctl;
  const doctorRun = opts.doctor;

  mkdirSync(opts.binDir, { recursive: true });

  // Daemon ships as a real .app bundle (not a flat binary) so macOS
  // TCC can persist the user's Accessibility grant across rebuilds.
  // TCC keys grants by bundle identifier — flat ad-hoc binaries get a
  // SHA-1-derived identifier that changes every build and invalidates
  // the grant. Inside the bundle the actual Mach-O still lives at
  // Contents/MacOS/<execName> so launchd can target it directly.
  const daemonAppDir = join(opts.binDir, DAEMON_APP_NAME);
  const daemonAppMacOSDir = join(daemonAppDir, "Contents", "MacOS");
  const daemonAppPlist = join(daemonAppDir, "Contents", "Info.plist");
  const daemonExecName = "claudedeck-daemon";
  const daemonBin = join(daemonAppMacOSDir, daemonExecName);
  const cliBin = join(opts.binDir, "claudedeck");

  // Migrate from the legacy flat-binary layout. Old installs left
  // ~/.local/bin/claudedeck-daemon as a regular file; without removal
  // it would coexist with the new .app bundle and confuse anyone who
  // greps PATH.
  const legacyDaemonPath = join(opts.binDir, "claudedeck-daemon");
  if (existsSync(legacyDaemonPath)) {
    try {
      const stat = statSync(legacyDaemonPath);
      if (stat.isFile()) {
        rmSync(legacyDaemonPath);
        io.stdout(`removed legacy flat binary at ${legacyDaemonPath}\n`);
      }
    } catch {
      // best-effort cleanup; keep going
    }
  }

  mkdirSync(daemonAppMacOSDir, { recursive: true });

  io.stdout(`compiling daemon → ${daemonBin}\n`);
  const daemonCode = await compile(join(opts.repoRoot, "daemon", "src", "index.ts"), daemonBin);
  if (daemonCode !== 0) {
    io.stderr(`daemon compile failed with exit code ${daemonCode}\n`);
    return 1;
  }
  ensureExecutable(daemonBin);

  io.stdout(`writing Info.plist → ${daemonAppPlist}\n`);
  writeFileSync(daemonAppPlist, buildDaemonInfoPlist());

  // Surface which signing path the codesigner is about to take.
  // Test injections set their own codesigner and bypass this probe —
  // we only run it in production (i.e. when the caller didn't override).
  if (!opts.codesigner) {
    const cert = await findSigningCert();
    if (cert) {
      io.stdout(`signed-with: ${cert} (TCC grant survives rebuilds)\n`);
    } else {
      io.stdout("signed-with: ad-hoc (Accessibility will reset on rebuild)\n");
      io.stderr(
        [
          "",
          "⚠️  Ad-hoc codesign — macOS TCC will invalidate the Accessibility",
          "    grant on every `./install.sh`. To make it persistent (one-time,",
          "    ~3 min):",
          "      1. Keychain Access → Certificate Assistant → Create a Certificate…",
          "      2. Name: ClaudeDeck Code Signing",
          "      3. Identity Type: Self Signed Root",
          "      4. Certificate Type: Code Signing  (do NOT 'Override Defaults')",
          "      5. Re-run ./install.sh — output will switch to",
          "         `signed-with: ClaudeDeck Code Signing`.",
          "    Full writeup: docs/2026-05-10-codesign-tcc-persistence.md",
          "",
        ].join("\n"),
      );
    }
  }

  // Sign the .app bundle (not just the inner Mach-O). `--deep` cascades
  // the signature to the embedded executable so launchd is happy and
  // TCC sees a coherent bundle identity.
  const daemonSignCode = await codesign(daemonAppDir);
  if (daemonSignCode !== 0) {
    io.stderr(`codesign daemon failed with exit code ${daemonSignCode}\n`);
    return 1;
  }

  // CLI is NOT compiled to a single binary — it's a small shell
  // wrapper that invokes `bun run cli/src/claudedeck.ts` against the
  // source tree. Why not compile like the daemon:
  //
  //   `claudedeck claude` spawns claude inside node-pty. Node-pty is a
  //   native module with a prebuilt `.node` binding + `spawn-helper`
  //   executable. `bun build --compile` bundles JS but cannot embed
  //   native binaries. A compiled CLI would fail at runtime with
  //   "node-pty is not installed" because the dynamic import(\"node-pty\")
  //   can't resolve outside the source tree's node_modules.
  //
  //   The shell wrapper keeps the source tree + node_modules reachable
  //   (bun resolves node-pty normally) while still giving users a
  //   `claudedeck` command on $PATH. The daemon stays compiled because
  //   launchd needs a single binary path and the daemon has no native
  //   deps.
  io.stdout(`writing cli wrapper → ${cliBin}\n`);
  const sourcePath = join(opts.repoRoot, "cli", "src", "claudedeck.ts");
  const wrapper = `#!/bin/bash\nexec bun run "${sourcePath}" "$@"\n`;
  writeFileSync(cliBin, wrapper, { mode: 0o755 });

  // Statusline forwarder — pipes Claude Code's per-turn statusline JSON
  // to the daemon's POST /context/:sid endpoint so we can show
  // per-session context-window % on Stream Deck slot keys. Sits in
  // ~/.local/bin alongside the daemon. Registered via installHooks
  // below (skipped automatically if the user has a custom statusline).
  const statuslineSrc = join(opts.repoRoot, "cli", "src", "statusline.sh");
  const statuslineDest = join(opts.binDir, "claudedeck-statusline");
  io.stdout(`installing statusline → ${statuslineDest}\n`);
  copyFileSync(statuslineSrc, statuslineDest);
  chmodSync(statuslineDest, 0o755);

  // Emulate runSetup without going back through runCli, so we can inject
  // the same binary path and launchctl function.
  const port = opts.port ?? 9127;
  mkdirSync(opts.claudedeckDir, { recursive: true });
  const configPath = join(opts.claudedeckDir, "config.toml");
  if (!existsSync(configPath)) {
    writeFileSync(
      configPath,
      `# Default ClaudeDeck daemon config — regenerate via \`claudedeck install\`.
[daemon]
http_host = "127.0.0.1"
http_port = ${port}

[sessions]
max = 10

[logging]
level = "info"
file = "${opts.claudedeckDir}/daemon.log"
`,
    );
  }
  installHooks({
    settingsPath: opts.claudeSettingsPath,
    port,
    statusLineScriptPath: statuslineDest,
  });

  // Project-level settings.local.json files override user-level
  // entirely (Claude Code does NOT merge them). Scan known project
  // roots and patch their statusLine so every project's sessions
  // forward context to the daemon — otherwise only sessions running
  // outside any patched-project directory pick up the user-level
  // statusLine entry.
  const installCwd = opts.cwd ?? process.cwd();
  const projectsResult = installStatusLineForProjects(statuslineDest, [installCwd], (m) =>
    io.stdout(`${m}\n`),
  );
  io.stdout(
    `statusline projects: patched=${projectsResult.patched} skipped=${projectsResult.skipped}\n`,
  );

  const plistPath = join(opts.launchAgentsDir, `${DEFAULT_LABEL}.plist`);
  writeLaunchAgentPlist(plistPath, {
    binaryPath: daemonBin,
    logPath: join(opts.claudedeckDir, "daemon.log"),
  });

  if (!opts.skipLaunchctl) {
    const uid = process.getuid?.() ?? 501;
    const res = await launchctl(["bootstrap", `gui/${uid}`, plistPath]);
    if (res.exitCode !== 0) {
      io.stderr(`launchctl bootstrap exited with ${res.exitCode}; continuing\n`);
    }
  }

  if (doctorRun) {
    const results = await doctorRun();
    io.stdout(`\n${formatDoctor(results)}\n`);
    const anyRed = results.some((r) => !r.ok);
    return anyRed ? 1 : 0;
  }

  return 0;
}

function ensureExecutable(path: string): void {
  try {
    chmodSync(path, 0o755);
  } catch {
    // If chmod fails (e.g. test stub already set perms), ignore.
  }
}
