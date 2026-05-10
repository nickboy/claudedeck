import { constants, accessSync, existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../../daemon/src/config";
import { CLAUDEDECK_HOOK_TAG, HOOK_EVENTS } from "../../hooks/install";

export interface DoctorResult {
  name: string;
  ok: boolean;
  detail: string;
}

type Fetcher = (url: string) => Promise<Response>;

interface ProcResult {
  stdout: string;
  exitCode: number;
}

type Proc = () => Promise<ProcResult>;

export function checkDaemonBinary(path: string): DoctorResult {
  if (!existsSync(path)) {
    return { name: "daemon-binary", ok: false, detail: `missing at ${path}` };
  }
  try {
    accessSync(path, constants.X_OK);
    return { name: "daemon-binary", ok: true, detail: path };
  } catch {
    return { name: "daemon-binary", ok: false, detail: `not executable: ${path}` };
  }
}

export interface DaemonRunningOpts {
  url: string;
  fetch?: Fetcher;
}

export async function checkDaemonRunning(opts: DaemonRunningOpts): Promise<DoctorResult> {
  const fetcher: Fetcher = opts.fetch ?? ((url) => fetch(url));
  try {
    const res = await fetcher(opts.url);
    if (!res.ok) {
      return { name: "daemon-running", ok: false, detail: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as { ok: boolean; sessions: number };
    return {
      name: "daemon-running",
      ok: body.ok === true,
      detail: `${body.sessions} session${body.sessions === 1 ? "" : "s"}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { name: "daemon-running", ok: false, detail: msg };
  }
}

/**
 * One entry inside `hooks[<event>][N].hooks[]`. Either a legacy command
 * hook (`type: "command"`, with a `command` string we tag with
 * `CLAUDEDECK_HOOK_TAG`) or an http hook (`type: "http"`, with a `url`
 * pointing at the daemon's `/hooks/<event>` endpoint). Both forms are
 * "ours" — the doctor check needs to recognise either, otherwise an
 * http-installed setup looks broken.
 */
type SettingsHookEntry = {
  type?: string;
  command?: string;
  url?: string;
};

export function checkHooksInstalled(settingsPath: string): DoctorResult {
  if (!existsSync(settingsPath)) {
    return { name: "hooks-installed", ok: false, detail: `missing ${settingsPath}` };
  }
  let parsed: { hooks?: Record<string, Array<{ hooks: SettingsHookEntry[] }>> };
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      hooks?: Record<string, Array<{ hooks: SettingsHookEntry[] }>>;
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name: "hooks-installed",
      ok: false,
      detail: `failed to parse ${settingsPath}: ${msg}`,
    };
  }
  const hooks = parsed.hooks ?? {};
  const missing: string[] = [];
  for (const event of HOOK_EVENTS) {
    const entries = hooks[event] ?? [];
    const hasOurs = entries.flatMap((e) => e.hooks).some((h) => isClaudeDeckHook(h, event));
    if (!hasOurs) missing.push(event);
  }
  if (missing.length > 0) {
    return { name: "hooks-installed", ok: false, detail: `missing events: ${missing.join(", ")}` };
  }
  return { name: "hooks-installed", ok: true, detail: `all ${HOOK_EVENTS.length} events` };
}

function isClaudeDeckHook(h: SettingsHookEntry, event: string): boolean {
  // Legacy command form (pre-PR #6) — tagged via CLAUDEDECK_HOOK_TAG
  // in the curl invocation.
  if (typeof h.command === "string" && h.command.includes(CLAUDEDECK_HOOK_TAG)) {
    return true;
  }
  // HTTP form (current) — URL points at the daemon's hook endpoint.
  // Match on prefix + suffix instead of an exact string so port-overrides
  // / host-overrides still recognise our hooks.
  if (typeof h.url === "string") {
    return h.url.startsWith("http://127.0.0.1") && h.url.endsWith(`/hooks/${event}`);
  }
  return false;
}

export interface LaunchdOpts {
  label: string;
  launchctl?: Proc;
}

export async function checkLaunchd(opts: LaunchdOpts): Promise<DoctorResult> {
  const run: Proc =
    opts.launchctl ??
    (async () => {
      const proc = Bun.spawn(["launchctl", "list"], { stdout: "pipe", stderr: "pipe" });
      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      return { stdout, exitCode };
    });
  const result = await run();
  if (result.exitCode !== 0) {
    return { name: "launchd", ok: false, detail: `launchctl list exited ${result.exitCode}` };
  }
  const matchLine = result.stdout.split("\n").find((line) => line.includes(opts.label));
  if (!matchLine) {
    return { name: "launchd", ok: false, detail: `${opts.label} not loaded` };
  }
  return { name: "launchd", ok: true, detail: matchLine.trim() };
}

export interface WhichOpts {
  which?: Proc;
}

export async function checkClaudeCli(opts: WhichOpts = {}): Promise<DoctorResult> {
  const run: Proc =
    opts.which ??
    (async () => {
      const proc = Bun.spawn(["which", "claude"], { stdout: "pipe", stderr: "pipe" });
      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      return { stdout, exitCode };
    });
  const result = await run();
  if (result.exitCode !== 0 || !result.stdout.trim()) {
    return { name: "claude-cli", ok: false, detail: "claude not on PATH" };
  }
  return { name: "claude-cli", ok: true, detail: result.stdout.trim() };
}

export interface KeychainProbeOpts {
  /** Injection: spawns `security find-generic-password ...` in production. */
  probe?: () => Promise<{ exitCode: number }>;
  service?: string;
}

/**
 * Green when macOS Keychain has an entry under service
 * `Claude Code-credentials` (where Claude Code writes its OAuth
 * access token on login). We intentionally do NOT read the password
 * — metadata presence is enough. Red tells the user to run
 * `claude login`.
 */
export async function checkKeychainCredentials(
  opts: KeychainProbeOpts = {},
): Promise<DoctorResult> {
  const service = opts.service ?? "Claude Code-credentials";
  const probe =
    opts.probe ??
    (async () => {
      const proc = Bun.spawn(["security", "find-generic-password", "-s", service], {
        stdout: "pipe",
        stderr: "pipe",
      });
      return { exitCode: await proc.exited };
    });
  const result = await probe();
  if (result.exitCode !== 0) {
    return {
      name: "keychain-credentials",
      ok: false,
      detail: `no '${service}' entry — run \`claude login\``,
    };
  }
  return {
    name: "keychain-credentials",
    ok: true,
    detail: `'${service}' present`,
  };
}

export function checkConfig(path: string): DoctorResult {
  try {
    loadConfig(path);
    return { name: "config", ok: true, detail: existsSync(path) ? path : "using defaults" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { name: "config", ok: false, detail: msg };
  }
}

export interface DoctorOpts {
  daemonBinaryPath: string;
  daemonUrl: string;
  daemonFetch?: Fetcher;
  settingsPath: string;
  launchdLabel: string;
  launchctl?: Proc;
  which?: Proc;
  configPath: string;
  keychainProbe?: KeychainProbeOpts["probe"];
}

export async function runDoctor(opts: DoctorOpts): Promise<DoctorResult[]> {
  const [binary, daemon, hooks, launchd, claudeCli, config, keychain] = await Promise.all([
    Promise.resolve(checkDaemonBinary(opts.daemonBinaryPath)),
    checkDaemonRunning({ url: opts.daemonUrl, fetch: opts.daemonFetch }),
    Promise.resolve(checkHooksInstalled(opts.settingsPath)),
    checkLaunchd({ label: opts.launchdLabel, launchctl: opts.launchctl }),
    checkClaudeCli({ which: opts.which }),
    Promise.resolve(checkConfig(opts.configPath)),
    checkKeychainCredentials({ probe: opts.keychainProbe }),
  ]);
  return [binary, daemon, hooks, launchd, claudeCli, config, keychain];
}

export function formatDoctor(results: DoctorResult[]): string {
  const nameWidth = Math.max(...results.map((r) => r.name.length));
  const lines = results.map((r) => {
    const icon = r.ok ? "✓" : "✗";
    return `${icon} ${r.name.padEnd(nameWidth)}  ${r.detail}`;
  });
  return lines.join("\n");
}
