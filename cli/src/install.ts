import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installHooks } from "../../hooks/install";
import { DEFAULT_LABEL, writeLaunchAgentPlist } from "../../hooks/launchd";
import type { CliIO } from "./claudedeck";
import { type DoctorResult, formatDoctor } from "./doctor";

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
  const proc = Bun.spawn(["codesign", "--sign", "-", "--force", path], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return await proc.exited;
};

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

  const daemonBin = join(opts.binDir, "claudedeck-daemon");
  const cliBin = join(opts.binDir, "claudedeck");

  io.stdout(`compiling daemon → ${daemonBin}\n`);
  const daemonCode = await compile(join(opts.repoRoot, "daemon", "src", "index.ts"), daemonBin);
  if (daemonCode !== 0) {
    io.stderr(`daemon compile failed with exit code ${daemonCode}\n`);
    return 1;
  }
  ensureExecutable(daemonBin);
  const daemonSignCode = await codesign(daemonBin);
  if (daemonSignCode !== 0) {
    io.stderr(`codesign daemon failed with exit code ${daemonSignCode}\n`);
    return 1;
  }

  io.stdout(`compiling cli → ${cliBin}\n`);
  const cliCode = await compile(join(opts.repoRoot, "cli", "src", "claudedeck.ts"), cliBin);
  if (cliCode !== 0) {
    io.stderr(`cli compile failed with exit code ${cliCode}\n`);
    return 1;
  }
  ensureExecutable(cliBin);
  const cliSignCode = await codesign(cliBin);
  if (cliSignCode !== 0) {
    io.stderr(`codesign cli failed with exit code ${cliSignCode}\n`);
    return 1;
  }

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
  installHooks({ settingsPath: opts.claudeSettingsPath, port });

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
