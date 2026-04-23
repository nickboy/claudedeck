import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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

/** Local alias for node-pty's pty handle — just the bits we need. */
type Pty = { write: (data: string) => void };

/**
 * Open a WebSocket to the daemon, register this process as a PTY
 * holder, and forward any `pty-write` events from the daemon into
 * the local PTY. Returns a handle with `close()` so the caller can
 * release the connection on claude exit.
 *
 * Design note: this is the CLI side of the belt-and-suspenders
 * permission path. Daemon continues to handle PreToolUse hooks as
 * before (held HTTP response → hookSpecificOutput on plugin press).
 * The NEW path runs in parallel: on permission:respond, daemon
 * also looks up a PTY holder whose cwd matches the target session
 * and fires a `pty-write` WS event with the keystroke. This CLI
 * process receives it here and writes to the local PTY, which
 * Claude sees as user keystroke input — working whether Claude is
 * still waiting on the hook or has already fallen through to a
 * terminal y/n prompt.
 *
 * Failure mode: if the daemon isn't running or the WS drops, claude
 * still works normally (the user can still type). Only the
 * Stream-Deck-through-PTY shortcut is lost for this session.
 */
function connectAsPtyHolder(
  pty: Pty,
  opts: { port: number; cwd: string; pid: number },
): { close: () => void } | null {
  let ws: WebSocket | null = null;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${opts.port}/ws`);
  } catch {
    return null;
  }
  const socket = ws;
  socket.addEventListener("open", () => {
    try {
      socket.send(
        JSON.stringify({
          type: "pty-holder:register",
          cwd: opts.cwd,
          pid: opts.pid,
        }),
      );
    } catch {
      // best-effort
    }
  });
  socket.addEventListener("message", (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(String(ev.data)) as { type?: string; data?: string };
      if (parsed.type === "pty-write" && typeof parsed.data === "string") {
        pty.write(parsed.data);
      }
    } catch {
      // malformed — ignore
    }
  });
  // Silent failure is fine — just means no keystroke injection this
  // session. User can still type manually.
  socket.addEventListener("error", () => {});
  return {
    close: () => {
      try {
        socket.close();
      } catch {
        // already closed
      }
    },
  };
}

/**
 * Restore the execute bit on node-pty's spawn-helper binary if it
 * lost it during install. Bun 1.3's installer has a bug where
 * prebuilt binaries arrive without executable permission bits; when
 * pty.spawn tries to posix_spawnp the helper, it fails with an
 * unhelpful "posix_spawnp failed". Idempotent: only chmods if the
 * current mode lacks 0o100 (owner execute).
 *
 * Bun has TWO locations that may each hold a copy of spawn-helper
 * depending on which path the dynamic import resolves through:
 *   1. project-local: `<repo>/node_modules/.bun/node-pty@.../node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper`
 *   2. user cache:    `~/.bun/install/cache/node-pty@1.1.0@@@1/prebuilds/darwin-arm64/spawn-helper`
 * We fix whichever exists.
 */
async function ensureSpawnHelperExecutable(): Promise<void> {
  const projectLocal = resolve(
    import.meta.dir ?? dirname(import.meta.path ?? "."),
    "..",
    "..",
    "node_modules",
    ".bun",
    "node-pty@1.1.0",
    "node_modules",
    "node-pty",
    "prebuilds",
    "darwin-arm64",
    "spawn-helper",
  );
  const userCache = resolve(
    homedir(),
    ".bun",
    "install",
    "cache",
    "node-pty@1.1.0@@@1",
    "prebuilds",
    "darwin-arm64",
    "spawn-helper",
  );
  for (const helper of [projectLocal, userCache]) {
    if (!existsSync(helper)) continue;
    const current = statSync(helper).mode;
    if ((current & 0o100) === 0) {
      chmodSync(helper, current | 0o755);
    }
  }
}

/**
 * Spawn `claude` inside a pseudoterminal so the daemon can inject
 * keystrokes later (Stream Deck YES press → write `1\r` to Claude's
 * stdin, just like the user typed it). This mirrors AgentDeck's
 * PTY-adapter pattern (`bridge/src/pty-manager.ts`) and is the
 * foundation for later X-2/X-3 WS-registration + keystroke routing.
 *
 * Without PTY wrap, Bun.spawn's inherited stdio means Claude's TUI
 * works but its stdin is tied to the user's TTY — there's no file
 * descriptor the daemon can write to. With PTY wrap, the daemon
 * (via the CLI process acting as a proxy) can write into Claude's
 * stdin programmatically on Stream Deck key press.
 *
 * `node-pty` is loaded via dynamic import so environments that
 * don't need PTY (tests, lint, Linux CI) don't require the native
 * binary to resolve. Installed as a regular dep in
 * `cli/package.json`; on macOS the prebuilt binary ships with the
 * package and no compile step is needed.
 */
async function runClaude(args: readonly string[], io: CliIO): Promise<number> {
  let ptyModule: typeof import("node-pty");
  try {
    ptyModule = await import("node-pty");
  } catch {
    io.stderr("node-pty is not installed. Install it with: bun add node-pty (in cli workspace).\n");
    return 1;
  }
  // Bun's installer occasionally drops the execute bit on node-pty's
  // prebuilt spawn-helper; without it, pty.spawn fails with an opaque
  // "posix_spawnp failed". Cheap to verify + restore — do it unconditionally
  // before the first spawn. Idempotent.
  try {
    await ensureSpawnHelperExecutable();
  } catch {
    // best-effort; pty.spawn will surface the real error if still broken
  }

  const cols = process.stdout.columns ?? 120;
  const rows = process.stdout.rows ?? 40;

  // Resolve claude via Bun.which so we can spawn it directly without a
  // shell intermediary. Going through `$SHELL -l -c "claude ..."` added
  // a layer that interacted poorly with bun's stdio handling — claude
  // would start but its TUI never attached cleanly.
  const claudeBin = Bun.which("claude");
  if (!claudeBin) {
    io.stderr("claude: command not found. Is Claude Code installed and on $PATH?\n");
    return 1;
  }

  // Trace logging so we can see each step when the wrapper silently
  // exits. Logged to ~/.claudedeck/cli.log so interactive output
  // isn't contaminated.
  const clog = (msg: string): void => {
    try {
      appendFileSync(
        resolve(process.env.HOME ?? "/tmp", ".claudedeck", "cli.log"),
        `${new Date().toISOString()} ${msg}\n`,
      );
    } catch {
      // best-effort
    }
  };

  clog(`runClaude bin=${claudeBin} args=${JSON.stringify(args)} cwd=${process.cwd()}`);
  clog(`stdin.isTTY=${process.stdin.isTTY} stdout.isTTY=${process.stdout.isTTY}`);

  let proc: import("node-pty").IPty;
  try {
    proc = ptyModule.spawn(claudeBin, [...args], {
      name: "xterm-256color",
      cols,
      rows,
      cwd: process.cwd(),
      env: process.env as Record<string, string>,
      handleFlowControl: true,
    });
  } catch (err) {
    clog(`pty.spawn THREW: ${err instanceof Error ? err.message : String(err)}`);
    io.stderr(`pty.spawn failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  clog(`pty spawned pid=${proc.pid}`);

  let firstDataLogged = false;
  proc.onData((data: string) => {
    if (!firstDataLogged) {
      clog(`first pty data (${data.length} bytes)`);
      firstDataLogged = true;
    }
    process.stdout.write(data);
  });

  // Announce this PTY to the daemon so Stream Deck permission
  // responses can arrive as keystroke writes (belt-and-suspenders
  // alongside the existing hookSpecificOutput path). Connection is
  // best-effort: if the daemon is unreachable, we continue without
  // keystroke injection — the hook path still works as today.
  const daemonWs = connectAsPtyHolder(proc, {
    port: 9127,
    cwd: process.cwd(),
    pid: process.pid,
  });

  // User keystrokes → Claude's PTY stdin. `process.stdin` must be
  // in raw mode so individual keys (including Ctrl+C) reach Claude
  // verbatim; otherwise the terminal driver would line-buffer and
  // intercept common control chars.
  const stdinIsTTY = process.stdin.isTTY;
  if (stdinIsTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (buf: Buffer) => {
    proc.write(buf.toString());
  });

  // Terminal resize → resize the PTY so Claude's TUI rerenders at
  // the correct dimensions.
  const onResize = (): void => {
    proc.resize(process.stdout.columns ?? 120, process.stdout.rows ?? 40);
  };
  if (process.stdout.isTTY) {
    process.stdout.on("resize", onResize);
  }

  return await new Promise<number>((resolve) => {
    proc.onExit(({ exitCode, signal }) => {
      clog(`pty exit exitCode=${exitCode} signal=${signal} firstData=${firstDataLogged}`);
      // Drain tick: onData and onExit are both async. The final
      // chunk of PTY output (e.g. claude's version string or the
      // last screen frame) may still be in transit when onExit
      // fires. Yield one tick so stdout writes land before we
      // release stdin and tear down.
      setTimeout(() => {
        if (stdinIsTTY) {
          try {
            process.stdin.setRawMode(false);
          } catch {
            // ignore — stdin might already be closed
          }
        }
        process.stdin.pause();
        process.stdin.removeAllListeners("data");
        if (process.stdout.isTTY) process.stdout.removeListener("resize", onResize);
        try {
          daemonWs?.close();
        } catch {
          // already closed or never connected — ignore
        }
        const code = exitCode ?? (signal ? 128 + signal : 1);
        if (code !== 0) io.stderr(`claude exited with code ${code}\n`);
        resolve(code);
      }, 50);
    });
  });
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
