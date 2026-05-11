import { homedir } from "node:os";
import { join } from "node:path";
import { installStatusLineForProjects, patchProjectSettingsAt } from "../../hooks/install";

/**
 * Path to the installed statusline forwarder script. The CLI install
 * step (`cli/src/install.ts:installStatusLineForProjects`) puts it
 * at this path; we hardcode here so the daemon doesn't need to know
 * about the install's `binDir`. Override via env var if the user
 * customised their install.
 */
function defaultScriptPath(): string {
  return (
    process.env.CLAUDEDECK_STATUSLINE_PATH ??
    join(homedir(), ".local", "bin", "claudedeck-statusline")
  );
}

export interface StatuslineAutoPatcherOptions {
  /** Override the installed script path. Defaults to `~/.local/bin/claudedeck-statusline`. */
  scriptPath?: string;
  /**
   * Injectable patcher so tests don't write to real settings.local.json
   * files. Defaults to `patchProjectSettingsAt`.
   */
  patcher?: typeof patchProjectSettingsAt;
}

/**
 * Auto-patch project-level `settings.local.json` files on SessionStart
 * so any new Claude Code project the user opens picks up our
 * statusLine forwarder — without them having to re-run install or
 * manually edit the file.
 *
 * Tradeoff: Claude Code reads `settings.local.json` at session start,
 * **before** the SessionStart hook fires. So the FIRST session in a
 * new project gets no `%` indicator on Stream Deck and a blank ctx
 * field in the terminal status bar. Subsequent sessions in that
 * same project pick it up. This is documented in
 * `docs/2026-05-10-codesign-tcc-persistence.md` and CLAUDE.md.
 *
 * In-memory dedup (`seen` set) prevents re-reading + re-writing the
 * settings file on every hook. Persists for daemon lifetime; a
 * daemon restart re-checks, which is also when projects that
 * already have our entry get re-confirmed.
 */
export class StatuslineAutoPatcher {
  private readonly scriptPath: string;
  private readonly patcher: typeof patchProjectSettingsAt;
  private readonly seen = new Set<string>();

  constructor(opts: StatuslineAutoPatcherOptions = {}) {
    this.scriptPath = opts.scriptPath ?? defaultScriptPath();
    this.patcher = opts.patcher ?? patchProjectSettingsAt;
  }

  /**
   * Check & maybe patch the given project's settings. Called from
   * the SessionStart hook handler. No-op when cwd has been seen in
   * this daemon process already.
   *
   * Returns the patcher result so tests can assert; callers can
   * ignore the return value.
   */
  maybePatch(cwd: string): "patched" | "skipped" | "noop" | "no-file" | "cached" {
    if (!cwd) return "cached";
    if (this.seen.has(cwd)) return "cached";
    this.seen.add(cwd);
    const result = this.patcher(cwd, this.scriptPath, (m) => console.log(m));
    // The patcher's logger already emits via console.log; add a tag
    // so daemon.log lines are filterable.
    if (result === "patched") {
      console.log(
        `statusline auto-patched ${cwd} — next Claude Code session in this project will report context %`,
      );
    } else if (result === "skipped") {
      console.log(`statusline skip: ${cwd} has a custom statusLine (left untouched)`);
    }
    return result;
  }
}

/**
 * Daemon startup-time scan that re-runs the installer's project-roots
 * patcher to repair any project whose `statusLine.command` got stale
 * (e.g. a previous install test leaked a tmpdir path into real
 * settings files, or a manual install moved the script and the old
 * entries weren't refreshed).
 *
 * Idempotent: projects whose `statusLine.command` already equals the
 * canonical script path are skipped without writing. Projects with a
 * non-claudedeck statusLine are also left alone. Only projects
 * containing a stale `*claudedeck-statusline*` path get rewritten.
 *
 * Errors are swallowed (logged, not thrown) so a flaky filesystem
 * can't take down daemon startup.
 */
export interface SelfHealOptions {
  /** Canonical statusline path. Defaults to `~/.local/bin/claudedeck-statusline`. */
  scriptPath?: string;
  /**
   * Injection: defaults to `installStatusLineForProjects`. Tests pass
   * a fake to avoid touching the filesystem.
   */
  installer?: (
    scriptPath: string,
    extras: readonly string[],
    log: (m: string) => void,
  ) => { patched: number; skipped: number };
  /** Sink for log lines. Defaults to `console.log`. */
  log?: (m: string) => void;
}

export function selfHealStatuslines(opts: SelfHealOptions = {}): {
  patched: number;
  skipped: number;
} {
  const scriptPath = opts.scriptPath ?? defaultScriptPath();
  const installer = opts.installer ?? installStatusLineForProjects;
  const log = opts.log ?? ((m: string) => console.log(m));
  try {
    const result = installer(scriptPath, [], log);
    if (result.patched > 0) {
      log(
        `statusline self-heal: patched=${result.patched} skipped=${result.skipped} — stale statusLine paths repaired`,
      );
    }
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`statusline self-heal failed: ${msg}`);
    return { patched: 0, skipped: 0 };
  }
}
