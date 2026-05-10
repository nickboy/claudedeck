import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
