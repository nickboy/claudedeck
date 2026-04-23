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

interface ClaudeSettings {
  hooks?: Partial<Record<HookEvent, ClaudeHookEntry[]>> &
    Record<string, ClaudeHookEntry[] | undefined>;
  [key: string]: unknown;
}

export interface InstallOptions {
  settingsPath: string;
  port: number;
}

export interface UninstallOptions {
  settingsPath: string;
}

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
  writeSettings(opts.settingsPath, settings);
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
  writeSettings(opts.settingsPath, settings);
}
