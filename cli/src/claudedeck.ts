import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { installHooks, uninstallHooks } from "../../hooks/install";
import { DEFAULT_LABEL, isLaunchAgentPlistOurs, writeLaunchAgentPlist } from "../../hooks/launchd";
import { formatDoctor, runDoctor } from "./doctor";
import { runInstall } from "./install";
import { runRoundtrip } from "./roundtrip";
import { runTestPermission } from "./testPermission";

export interface CliOptions {
  claudedeckDir: string;
  claudeSettingsPath: string;
  launchAgentsDir: string;
  binaryPath: string;
  /**
   * If true, `setup` runs `launchctl bootstrap`. Default true in production,
   * disabled in tests so specs don't mutate the host's LaunchServices.
   */
  runLaunchctl: boolean;
  /** HTTP port the hook entries and `status` command will target. */
  port?: number;
}

export interface CliIO {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
}

const USAGE = `Usage: claudedeck <command> [...args]

Commands:
  install [--skip-launchctl]
                        One-shot install: compiles daemon + CLI
                        binaries into ~/.local/bin, runs setup,
                        bootstraps LaunchAgent, then doctor.
  setup [--uninstall] [--skip-launchctl]
                        Just the hooks + plist + LaunchAgent parts
                        of install (doesn't compile binaries).
                        --uninstall reverses without touching
                        user-authored hooks.
  doctor                Health report: daemon binary, daemon running,
                        hooks installed, LaunchAgent loaded, Claude
                        CLI on PATH, config valid. Exits non-zero
                        if any check fails.
  test-roundtrip [--port N]
                        End-to-end smoke: POST a synthetic hook,
                        assert the WS broadcast arrives. Without
                        --port, spins up an ephemeral in-process
                        daemon (useful for CI). With --port, targets
                        the running daemon on that port so external
                        WS subscribers can observe the event too.
  test-permission [--port N] [--timeout-ms N]
                        Interactive permission test: fires a synthetic
                        PreToolUse hook, prints 'press a key now',
                        and waits for the Stream Deck response.
                        No Claude Code needed. Reports exactly whether
                        the daemon ↔ plugin ↔ key chain returned a
                        decision. Default port 9127, timeout 300s.
  claude [args...]      Exec the real \`claude\` CLI with args passed
                        through.
  status [--port N]     GET http://127.0.0.1:<port>/health and print
                        the response JSON.
  logs                  tail -f ~/.claudedeck/daemon.log.
  --help, -h            This message.
`;

export function defaultCliOptions(): CliOptions {
  const home = homedir();
  return {
    claudedeckDir: join(home, ".claudedeck"),
    claudeSettingsPath: join(home, ".claude", "settings.local.json"),
    launchAgentsDir: join(home, "Library", "LaunchAgents"),
    binaryPath: join(home, ".local", "bin", "claudedeck-daemon"),
    runLaunchctl: true,
  };
}

export async function runCli(
  argv: readonly string[],
  opts: CliOptions,
  io: CliIO,
): Promise<number> {
  const [command, ...rest] = argv;
  if (!command) {
    io.stderr(USAGE);
    return 1;
  }
  switch (command) {
    case "--help":
    case "-h":
    case "help":
      io.stdout(USAGE);
      return 0;
    case "install":
      return runInstallCommand(rest, opts, io);
    case "setup":
      return runSetup(rest, opts, io);
    case "doctor":
      return runDoctorCommand(opts, io);
    case "test-roundtrip":
      return runRoundtripCommand(rest, io);
    case "test-permission":
      return runTestPermissionCommand(rest, opts, io);
    case "status":
      return runStatus(rest, opts, io);
    case "claude":
      return runClaude(rest, io);
    case "logs":
      return runLogs(opts, io);
    default:
      io.stderr(`claudedeck: unknown command "${command}"\n\n${USAGE}`);
      return 1;
  }
}

async function runInstallCommand(
  args: readonly string[],
  opts: CliOptions,
  io: CliIO,
): Promise<number> {
  const skipLaunchctl = args.includes("--skip-launchctl");
  // Resolve repo root from the location of THIS file — survives both
  // dev mode (cli/src/claudedeck.ts) and compiled binary (which embeds
  // the tsx source via bun --compile).
  const here = resolve(import.meta.dir ?? dirname(import.meta.path ?? "."));
  // cli/src → repo root is two levels up.
  const repoRoot = resolve(here, "..", "..");
  const port = opts.port ?? 9127;
  return runInstall(
    {
      repoRoot,
      binDir: dirname(opts.binaryPath),
      claudedeckDir: opts.claudedeckDir,
      claudeSettingsPath: opts.claudeSettingsPath,
      launchAgentsDir: opts.launchAgentsDir,
      skipLaunchctl,
      port,
      doctor: () =>
        runDoctor({
          daemonBinaryPath: opts.binaryPath,
          daemonUrl: `http://127.0.0.1:${port}/health`,
          settingsPath: opts.claudeSettingsPath,
          launchdLabel: "com.nickboy.claudedeck",
          configPath: join(opts.claudedeckDir, "config.toml"),
        }),
    },
    io,
  );
}

async function runTestPermissionCommand(
  args: readonly string[],
  opts: CliOptions,
  io: CliIO,
): Promise<number> {
  const portIdx = args.indexOf("--port");
  const explicitPort = portIdx >= 0 ? Number.parseInt(args[portIdx + 1] ?? "", 10) : undefined;
  const timeoutIdx = args.indexOf("--timeout-ms");
  const timeoutMs = timeoutIdx >= 0 ? Number.parseInt(args[timeoutIdx + 1] ?? "", 10) : undefined;
  if (portIdx >= 0 && (!explicitPort || Number.isNaN(explicitPort))) {
    io.stderr("claudedeck: --port requires a numeric argument\n");
    return 1;
  }
  if (timeoutIdx >= 0 && (!timeoutMs || Number.isNaN(timeoutMs))) {
    io.stderr("claudedeck: --timeout-ms requires a numeric argument\n");
    return 1;
  }
  return runTestPermission({ targetPort: explicitPort ?? opts.port ?? 9127, timeoutMs }, io);
}

async function runRoundtripCommand(args: readonly string[], io: CliIO): Promise<number> {
  const portIdx = args.indexOf("--port");
  const targetPort = portIdx >= 0 ? Number.parseInt(args[portIdx + 1] ?? "", 10) : undefined;
  if (portIdx >= 0 && (!targetPort || Number.isNaN(targetPort))) {
    io.stderr("claudedeck: --port requires a numeric argument\n");
    return 1;
  }
  return runRoundtrip({ targetPort }, io);
}

async function runDoctorCommand(opts: CliOptions, io: CliIO): Promise<number> {
  const port = opts.port ?? 9127;
  const results = await runDoctor({
    daemonBinaryPath: opts.binaryPath,
    daemonUrl: `http://127.0.0.1:${port}/health`,
    settingsPath: opts.claudeSettingsPath,
    launchdLabel: "com.nickboy.claudedeck",
    configPath: join(opts.claudedeckDir, "config.toml"),
  });
  io.stdout(`${formatDoctor(results)}\n`);
  return results.every((r) => r.ok) ? 0 : 1;
}

async function runSetup(args: readonly string[], opts: CliOptions, io: CliIO): Promise<number> {
  const uninstall = args.includes("--uninstall");
  const skipLaunchctl = args.includes("--skip-launchctl");
  const effectiveOpts: CliOptions = skipLaunchctl ? { ...opts, runLaunchctl: false } : opts;
  if (uninstall) return runUninstall(effectiveOpts, io);

  const port = effectiveOpts.port ?? 9127;

  mkdirSync(effectiveOpts.claudedeckDir, { recursive: true });
  const configPath = join(effectiveOpts.claudedeckDir, "config.toml");
  if (!existsSync(configPath)) {
    writeFileSync(
      configPath,
      `# Default ClaudeDeck daemon config — regenerate via \`claudedeck setup\`.
[daemon]
http_host = "127.0.0.1"
http_port = ${port}

[sessions]
max = 10

[logging]
level = "info"
file = "${effectiveOpts.claudedeckDir}/daemon.log"
`,
    );
  }

  installHooks({ settingsPath: effectiveOpts.claudeSettingsPath, port });

  const plistPath = join(effectiveOpts.launchAgentsDir, `${DEFAULT_LABEL}.plist`);
  writeLaunchAgentPlist(plistPath, {
    binaryPath: effectiveOpts.binaryPath,
    logPath: join(effectiveOpts.claudedeckDir, "daemon.log"),
  });

  if (effectiveOpts.runLaunchctl) {
    const proc = Bun.spawn(
      ["launchctl", "bootstrap", `gui/${process.getuid?.() ?? 501}`, plistPath],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const code = await proc.exited;
    if (code !== 0) {
      io.stderr(`launchctl bootstrap exited with code ${code}; you may need to run it manually.\n`);
    }
  } else {
    io.stdout("skipping launchctl bootstrap (--skip-launchctl); daemon will not auto-start.\n");
  }

  io.stdout(`setup complete. daemon log: ${join(effectiveOpts.claudedeckDir, "daemon.log")}\n`);
  return 0;
}

async function runUninstall(opts: CliOptions, io: CliIO): Promise<number> {
  const plistPath = join(opts.launchAgentsDir, `${DEFAULT_LABEL}.plist`);

  if (opts.runLaunchctl && existsSync(plistPath)) {
    const proc = Bun.spawn(
      ["launchctl", "bootout", `gui/${process.getuid?.() ?? 501}`, plistPath],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    await proc.exited;
  }

  if (isLaunchAgentPlistOurs(plistPath)) {
    unlinkSync(plistPath);
  }

  uninstallHooks({ settingsPath: opts.claudeSettingsPath });

  io.stdout("uninstall complete. hook entries and launch agent removed.\n");
  return 0;
}

async function runStatus(args: readonly string[], opts: CliOptions, io: CliIO): Promise<number> {
  const portArg = args[args.indexOf("--port") + 1];
  const port = portArg ? Number.parseInt(portArg, 10) : (opts.port ?? 9127);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    const body = await res.text();
    io.stdout(body);
    return res.ok ? 0 : 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`daemon unreachable on port ${port}: ${msg}\n`);
    return 1;
  }
}

async function runClaude(args: readonly string[], io: CliIO): Promise<number> {
  const proc = Bun.spawn(["claude", ...args], {
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) io.stderr(`claude exited with code ${code}\n`);
  return code;
}

async function runLogs(opts: CliOptions, io: CliIO): Promise<number> {
  const logPath = join(opts.claudedeckDir, "daemon.log");
  if (!existsSync(logPath)) {
    io.stderr(`log file not found at ${logPath}; has the daemon started yet?\n`);
    return 1;
  }
  const proc = Bun.spawn(["tail", "-f", logPath], {
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  return code;
}

if (import.meta.main) {
  runCli(process.argv.slice(2), defaultCliOptions(), {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  })
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
