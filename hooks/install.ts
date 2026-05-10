import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Historical marker string used when ClaudeDeck wrote `type: "command"`
 * hook entries wrapping a curl invocation. Still recognised by the
 * uninstall path so migrations from older installs clean up properly.
 */
export const CLAUDEDECK_HOOK_TAG = "# claudedeck-hook";

export const HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "Notification",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * Shape of Claude Code's native HTTP hook type. Claude POSTs the
 * same JSON body that a command hook would receive on stdin, and
 * honours the response body the same way. Lets us lean on Claude's
 * own hook timeout (600 s default) and skips the curl subprocess
 * lifecycle entirely — no more "subs=0 during plugin restart"
 * fire-and-forget race, no more `|| true` swallow, no more
 * stdout-vs-stderr worries.
 */
interface ClaudeHookHttp {
  type: "http";
  url: string;
  /** Seconds. Optional per Claude Code docs; default is 600. */
  timeout?: number;
}

/** Legacy shape — kept so the uninstall path can still clean up old installs. */
interface ClaudeHookCommand {
  type: "command";
  command: string;
}

type ClaudeHookDefinition = ClaudeHookHttp | ClaudeHookCommand;

interface ClaudeHookEntry {
  matcher: string;
  hooks: ClaudeHookDefinition[];
}

interface ClaudeStatusLine {
  type: "command";
  command: string;
}

interface ClaudeSettings {
  hooks?: Partial<Record<HookEvent, ClaudeHookEntry[]>> &
    Record<string, ClaudeHookEntry[] | undefined>;
  statusLine?: ClaudeStatusLine;
  [key: string]: unknown;
}

export interface InstallOptions {
  settingsPath: string;
  port: number;
  /**
   * Absolute path to the claudedeck-statusline shell script that
   * forwards Claude Code's statusline JSON to the daemon
   * (`POST /context/:sid`). When set, install registers a
   * `statusLine` entry in the settings file unless the user
   * already has a custom one (see `installStatusLine` for the
   * conflict-detection rule).
   */
  statusLineScriptPath?: string;
}

export interface UninstallOptions {
  settingsPath: string;
}

/**
 * Marker we leave in the statusline script path itself
 * (`/path/to/claudedeck-statusline`) so we can recognise our own
 * entry and replace it on subsequent installs without disturbing
 * a user's hand-rolled statusline command.
 */
export const CLAUDEDECK_STATUSLINE_BASENAME = "claudedeck-statusline";

export function buildClaudedeckHookEntry(event: HookEvent, port: number): ClaudeHookHttp {
  return {
    type: "http",
    url: `http://127.0.0.1:${port}/hooks/${event}`,
    timeout: 600,
  };
}

function readSettings(path: string): ClaudeSettings {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ClaudeSettings;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`failed to read ${path}: ${msg}`);
  }
}

function writeSettings(path: string, data: ClaudeSettings): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Identify hooks we wrote, regardless of which format. We need to
 * recognise both the new http entries and any legacy command entries
 * so `install` replaces them cleanly and `uninstall` doesn't leave
 * stale config from a previous version.
 *
 * - http entries: URL starts with `http://127.0.0.1:` AND ends with
 *   `/hooks/<event>` — this guards against matching a user's own
 *   HTTP hook pointing somewhere else.
 * - command entries: contain the CLAUDEDECK_HOOK_TAG marker string.
 */
function isOurHook(hook: ClaudeHookDefinition, event: HookEvent): boolean {
  if (hook.type === "http") {
    return hook.url.startsWith("http://127.0.0.1:") && hook.url.endsWith(`/hooks/${event}`);
  }
  if (hook.type === "command") {
    return hook.command.includes(CLAUDEDECK_HOOK_TAG);
  }
  return false;
}

function stripOurHooks(entries: ClaudeHookEntry[], event: HookEvent): ClaudeHookEntry[] {
  return entries
    .map((entry) => ({
      ...entry,
      hooks: entry.hooks.filter((h) => !isOurHook(h, event)),
    }))
    .filter((entry) => entry.hooks.length > 0);
}

export function installHooks(opts: InstallOptions): void {
  const settings = readSettings(opts.settingsPath);
  const hooks = (settings.hooks ?? {}) as Record<string, ClaudeHookEntry[] | undefined>;

  for (const event of HOOK_EVENTS) {
    const existing = hooks[event] ?? [];
    const withoutOurs = stripOurHooks(existing, event);
    const ourEntry: ClaudeHookEntry = {
      matcher: "",
      hooks: [buildClaudedeckHookEntry(event, opts.port)],
    };
    hooks[event] = [...withoutOurs, ourEntry];
  }

  settings.hooks = hooks;

  // Install the statusline command if a script path was provided
  // and the user doesn't already have a custom statusline. We
  // recognise our own previous installs by the script basename
  // (`claudedeck-statusline`) and replace those happily; anything
  // else is left alone so we never clobber a hand-rolled config.
  if (opts.statusLineScriptPath) {
    installStatusLine(settings, opts.statusLineScriptPath);
  }

  writeSettings(opts.settingsPath, settings);
}

function installStatusLine(settings: ClaudeSettings, scriptPath: string): void {
  const existing = settings.statusLine;
  if (
    existing &&
    existing.type === "command" &&
    typeof existing.command === "string" &&
    !existing.command.includes(CLAUDEDECK_STATUSLINE_BASENAME)
  ) {
    // User has their own custom statusline. Don't overwrite — they
    // can chain ours manually by editing their script. Leaving a
    // single console.log so the install path makes the skip visible.
    console.log(
      `claudedeck: leaving existing statusLine command alone (${existing.command}).` +
        ` To enable per-session context %, chain ${scriptPath} into it.`,
    );
    return;
  }
  settings.statusLine = {
    type: "command",
    command: scriptPath,
  };
}

/**
 * Patch every discoverable project-level `.claude/settings.local.json`
 * with our statusLine. Claude Code does NOT merge user-level and
 * project-level settings — if a project file exists, it wins
 * outright. PR #49's user-level install missed every project that
 * already had a settings file (e.g. obsidian, claudedeck workspace).
 *
 * Candidate roots scanned (each direct subdirectory's
 * `.claude/settings.local.json` is patched if present):
 *
 *   1. Every entry returned by `claudedeckPatchProjects()` — by
 *      default scans `~/workspace/*`. Users with projects elsewhere
 *      can set `CLAUDEDECK_PATCH_PROJECTS` to a colon-separated
 *      list of parent directories (e.g. `~/code:~/dev`).
 *
 *   2. The current working directory at install time (so running
 *      `claudedeck install` from a project root patches it even
 *      when the project lives outside `~/workspace`).
 *
 * Per file: skip if a custom statusLine already exists (anything
 * whose command doesn't contain `claudedeck-statusline`); replace
 * any existing claudedeck-statusline entry so a rebuild of the
 * forwarder script picks up the new path.
 */
export function installStatusLineForProjects(
  scriptPath: string,
  extraProjects: readonly string[] = [],
  log: (msg: string) => void = (m) => console.log(m),
): { patched: number; skipped: number } {
  const roots = projectRootsToScan(extraProjects);
  let patched = 0;
  let skipped = 0;
  const seen = new Set<string>();
  for (const project of roots) {
    const settingsPath = join(project, ".claude", "settings.local.json");
    if (seen.has(settingsPath)) continue;
    seen.add(settingsPath);
    if (!existsSync(settingsPath)) continue;
    const result = patchProjectSettings(settingsPath, scriptPath, log);
    if (result === "patched") patched += 1;
    if (result === "skipped") skipped += 1;
  }
  return { patched, skipped };
}

/**
 * Resolve the set of directories to scan for project-level settings.
 * Each returned path is expected to be a project root (will get a
 * `.claude/settings.local.json` check applied). Order:
 *
 *   1. Direct subdirectories of every parent in
 *      `CLAUDEDECK_PATCH_PROJECTS` (colon-separated env var). When
 *      unset, defaults to `~/workspace`.
 *   2. `extraProjects` — additional project roots the caller wants
 *      to include (typically just the install's cwd).
 */
function projectRootsToScan(extraProjects: readonly string[]): string[] {
  const parents = (process.env.CLAUDEDECK_PATCH_PROJECTS ?? join(homedir(), "workspace"))
    .split(":")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p));
  const roots: string[] = [...extraProjects];
  for (const parent of parents) {
    if (!existsSync(parent)) continue;
    let entries: string[];
    try {
      entries = readdirSync(parent);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = join(parent, name);
      try {
        if (statSync(full).isDirectory()) roots.push(full);
      } catch {
        // dead symlink, perms — skip
      }
    }
  }
  return roots;
}

/**
 * Patch a single project's `.claude/settings.local.json` with the
 * statusLine forwarder. Returns:
 *
 *   - "patched"   — file existed and was modified (or replaced an
 *                   existing claudedeck-statusline entry)
 *   - "noop"      — file already had the same scriptPath, no write
 *   - "skipped"   — user has a custom statusLine; we left it alone
 *   - "no-file"   — `<project>/.claude/settings.local.json` doesn't
 *                   exist. The user-level entry (which we always
 *                   install) covers these projects already.
 *
 * Used by daemon's SessionStart handler to auto-patch any project
 * we hadn't seen at install time. In-memory dedup is the caller's
 * responsibility (path → result Set).
 */
export function patchProjectSettingsAt(
  projectRoot: string,
  scriptPath: string,
  log: (msg: string) => void = (m) => console.log(m),
): "patched" | "skipped" | "noop" | "no-file" {
  const settingsPath = join(projectRoot, ".claude", "settings.local.json");
  if (!existsSync(settingsPath)) return "no-file";
  return patchProjectSettings(settingsPath, scriptPath, log);
}

function patchProjectSettings(
  settingsPath: string,
  scriptPath: string,
  log: (msg: string) => void,
): "patched" | "skipped" | "noop" {
  const settings = readSettings(settingsPath);
  const existing = settings.statusLine;
  if (
    existing &&
    existing.type === "command" &&
    typeof existing.command === "string" &&
    !existing.command.includes(CLAUDEDECK_STATUSLINE_BASENAME)
  ) {
    log(
      `claudedeck: project ${dirname(dirname(settingsPath))} has a custom statusLine` +
        ` (${existing.command}); leaving it alone`,
    );
    return "skipped";
  }
  const before = existing?.command;
  settings.statusLine = { type: "command", command: scriptPath };
  if (before === scriptPath) return "noop";
  writeSettings(settingsPath, settings);
  log(`claudedeck: patched statusLine in ${settingsPath}`);
  return "patched";
}

export function uninstallHooks(opts: UninstallOptions): void {
  if (!existsSync(opts.settingsPath)) return;
  const settings = readSettings(opts.settingsPath);
  const hooks = (settings.hooks ?? {}) as Record<string, ClaudeHookEntry[] | undefined>;

  for (const event of Object.keys(hooks)) {
    const entries = hooks[event];
    if (!entries) continue;
    const cleaned = stripOurHooks(entries, event as HookEvent);
    if (cleaned.length === 0) {
      delete hooks[event];
    } else {
      hooks[event] = cleaned;
    }
  }

  settings.hooks = hooks;

  // Drop our statusline entry if we installed one. Same recognition
  // rule as install: we only own entries whose command path contains
  // `claudedeck-statusline`. Anything else stays.
  const sl = settings.statusLine;
  if (
    sl &&
    sl.type === "command" &&
    typeof sl.command === "string" &&
    sl.command.includes(CLAUDEDECK_STATUSLINE_BASENAME)
  ) {
    settings.statusLine = undefined;
  }

  writeSettings(opts.settingsPath, settings);
}
