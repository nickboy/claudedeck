import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { installHooks, uninstallHooks } from "../../hooks/install";
import { DEFAULT_LABEL, isLaunchAgentPlistOurs, writeLaunchAgentPlist } from "../../hooks/launchd";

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
  setup [--uninstall] [--skip-launchctl]
                        Install (or uninstall) ClaudeDeck: creates
                        ~/.claudedeck, writes default config.toml,
                        installs Claude Code hook entries into
                        ~/.claude/settings.local.json, installs the
                        LaunchAgent plist. --uninstall reverses all
                        of these without touching user-authored hooks.
                        --skip-launchctl writes/removes the plist but
                        does not run \`launchctl bootstrap/bootout\`
                        (useful for dev / CI / Linux).
  claude [args...]      Exec the real \`claude\` CLI with args passed
                        through. Hooks observe the session through
                        the daemon; no PTY wrapping.
  status [--port N]     GET http://127.0.0.1:<port>/health and print
                        the response JSON. Defaults to port 9127.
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
    case "setup":
      return runSetup(rest, opts, io);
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
