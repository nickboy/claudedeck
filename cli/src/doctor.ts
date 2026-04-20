import { constants, accessSync, existsSync, readFileSync, statSync } from "node:fs";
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

export function checkHooksInstalled(settingsPath: string): DoctorResult {
  if (!existsSync(settingsPath)) {
    return { name: "hooks-installed", ok: false, detail: `missing ${settingsPath}` };
  }
  let parsed: { hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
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
    const hasOurs = entries
      .flatMap((e) => e.hooks)
      .some((h) => h.command.includes(CLAUDEDECK_HOOK_TAG));
    if (!hasOurs) missing.push(event);
  }
  if (missing.length > 0) {
    return { name: "hooks-installed", ok: false, detail: `missing events: ${missing.join(", ")}` };
  }
  return { name: "hooks-installed", ok: true, detail: `all ${HOOK_EVENTS.length} events` };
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

/**
 * Green when `~/.claudedeck/cookie` exists and has mode 0600; red otherwise.
 * Missing file is red (plan poller will emit `plan:error` until a cookie is set).
 */
export function checkCookieConfigured(path: string): DoctorResult {
  if (!existsSync(path)) {
    return {
      name: "cookie-configured",
      ok: false,
      detail: `missing ${path} (run \`claudedeck cookie-set\`)`,
    };
  }
  try {
    const mode = statSync(path).mode & 0o777;
    if (mode !== 0o600) {
      return {
        name: "cookie-configured",
        ok: false,
        detail: `mode ${mode.toString(8).padStart(3, "0")} (expected 600) at ${path}`,
      };
    }
    return { name: "cookie-configured", ok: true, detail: path };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { name: "cookie-configured", ok: false, detail: msg };
  }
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
  cookiePath: string;
}

export async function runDoctor(opts: DoctorOpts): Promise<DoctorResult[]> {
  const [binary, daemon, hooks, launchd, claudeCli, config, cookie] = await Promise.all([
    Promise.resolve(checkDaemonBinary(opts.daemonBinaryPath)),
    checkDaemonRunning({ url: opts.daemonUrl, fetch: opts.daemonFetch }),
    Promise.resolve(checkHooksInstalled(opts.settingsPath)),
    checkLaunchd({ label: opts.launchdLabel, launchctl: opts.launchctl }),
    checkClaudeCli({ which: opts.which }),
    Promise.resolve(checkConfig(opts.configPath)),
    Promise.resolve(checkCookieConfigured(opts.cookiePath)),
  ]);
  return [binary, daemon, hooks, launchd, claudeCli, config, cookie];
}

export function formatDoctor(results: DoctorResult[]): string {
  const nameWidth = Math.max(...results.map((r) => r.name.length));
  const lines = results.map((r) => {
    const icon = r.ok ? "✓" : "✗";
    return `${icon} ${r.name.padEnd(nameWidth)}  ${r.detail}`;
  });
  return lines.join("\n");
}
