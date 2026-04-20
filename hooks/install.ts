import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Marker string embedded in every hook command ClaudeDeck writes. Used to
 * recognise our entries when re-installing or uninstalling so we never
 * touch hooks belonging to the user or other tools.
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

interface ClaudeHookCommand {
  type: "command";
  command: string;
}

interface ClaudeHookEntry {
  matcher: string;
  hooks: ClaudeHookCommand[];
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

export function buildClaudedeckHookEntry(event: HookEvent, port: number): ClaudeHookCommand {
  const url = `http://127.0.0.1:${port}/hooks/${event}`;
  // stdout MUST flow through: for PreToolUse the daemon returns a
  // hookSpecificOutput JSON body that Claude Code reads and acts on.
  // Non-PreToolUse events return {received:true} which has no
  // hookSpecificOutput and is therefore ignored by Claude — safe to
  // emit for every event.
  const command = `curl -sf -X POST ${url} -H 'Content-Type: application/json' -d @- 2>/dev/null || true ${CLAUDEDECK_HOOK_TAG}`;
  return { type: "command", command };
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

function isOurCommand(cmd: ClaudeHookCommand): boolean {
  return cmd.command.includes(CLAUDEDECK_HOOK_TAG);
}

function stripOurCommands(entries: ClaudeHookEntry[]): ClaudeHookEntry[] {
  return entries
    .map((entry) => ({
      ...entry,
      hooks: entry.hooks.filter((h) => !isOurCommand(h)),
    }))
    .filter((entry) => entry.hooks.length > 0);
}

export function installHooks(opts: InstallOptions): void {
  const settings = readSettings(opts.settingsPath);
  const hooks = (settings.hooks ?? {}) as Record<string, ClaudeHookEntry[] | undefined>;

  for (const event of HOOK_EVENTS) {
    const existing = hooks[event] ?? [];
    const withoutOurs = stripOurCommands(existing);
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
    const cleaned = stripOurCommands(entries);
    if (cleaned.length === 0) {
      delete hooks[event];
    } else {
      hooks[event] = cleaned;
    }
  }

  settings.hooks = hooks;
  writeSettings(opts.settingsPath, settings);
}
