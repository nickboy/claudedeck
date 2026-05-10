import { type spawn as nodeSpawn, spawn } from "node:child_process";

/**
 * Hotkey combo (e.g. "ctrl+opt+space", "cmd+shift+;", "f19") parsed
 * into the modifiers + final key the AppleScript builder needs.
 *
 * Modifiers: cmd / ctrl / opt (alias `option`/`alt`) / shift.
 * Final key: a single printable character, the literal `space`,
 * or a function key `f1` … `f20`.
 *
 * Function keys are emitted as `key code N` (lookup table below);
 * everything else uses `keystroke "X"`. Either form accepts the
 * same `using {… down}` modifier list.
 */
export type AppleModifier = "command" | "control" | "option" | "shift";
export type ParsedHotkey = {
  modifiers: AppleModifier[];
  key: { kind: "char"; value: string } | { kind: "keycode"; value: number };
};

const MOD_ALIASES: Record<string, AppleModifier> = {
  cmd: "command",
  command: "command",
  ctrl: "control",
  control: "control",
  opt: "option",
  option: "option",
  alt: "option",
  shift: "shift",
};

// macOS virtual key codes for F1–F20. Used only when the user types
// `f19` / `f1` etc; ordinary character keys go through `keystroke`.
const FUNCTION_KEYCODES: Record<string, number> = {
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
  f13: 105,
  f14: 107,
  f15: 113,
  f16: 106,
  f17: 64,
  f18: 79,
  f19: 80,
  f20: 90,
};

/**
 * Parse a `+`-delimited combo string into modifiers + final key.
 *
 * Throws on:
 *   - empty input
 *   - unknown token (typos like `controll+space`)
 *   - more than one non-modifier key (`ctrl+a+b`)
 *   - no non-modifier key at all (`ctrl+shift`)
 */
export function parseHotkey(combo: string): ParsedHotkey {
  if (typeof combo !== "string" || combo.trim().length === 0) {
    throw new Error("wispr hotkey must be a non-empty string");
  }
  const tokens = combo
    .toLowerCase()
    .split("+")
    .map((t) => t.trim())
    .filter(Boolean);

  const modifiers: AppleModifier[] = [];
  let key: ParsedHotkey["key"] | undefined;

  for (const token of tokens) {
    const mod = MOD_ALIASES[token];
    if (mod) {
      if (!modifiers.includes(mod)) modifiers.push(mod);
      continue;
    }
    if (FUNCTION_KEYCODES[token] !== undefined) {
      if (key) throw new Error(`wispr hotkey "${combo}" has multiple non-modifier keys`);
      key = { kind: "keycode", value: FUNCTION_KEYCODES[token] };
      continue;
    }
    if (token === "space") {
      if (key) throw new Error(`wispr hotkey "${combo}" has multiple non-modifier keys`);
      key = { kind: "char", value: " " };
      continue;
    }
    if (token.length === 1) {
      if (key) throw new Error(`wispr hotkey "${combo}" has multiple non-modifier keys`);
      key = { kind: "char", value: token };
      continue;
    }
    throw new Error(`wispr hotkey "${combo}" has unrecognized token "${token}"`);
  }

  if (!key) {
    throw new Error(`wispr hotkey "${combo}" needs a non-modifier key`);
  }
  return { modifiers, key };
}

/**
 * Build the AppleScript that synthesizes the parsed hotkey via
 * System Events, wrapped in try/on error so a missing Accessibility
 * grant surfaces as a captured stdout line in `~/.claudedeck/daemon.log`
 * (mirrors `ghosttyFocus.buildAppleScript` 1:1).
 *
 * Accepts either a combo string (parsed inline) or a pre-parsed
 * struct (so tests don't have to round-trip through the parser).
 */
export function buildAppleScript(hotkey: ParsedHotkey | string): string {
  const parsed = typeof hotkey === "string" ? parseHotkey(hotkey) : hotkey;
  const usingClause =
    parsed.modifiers.length > 0
      ? ` using {${parsed.modifiers.map((m) => `${m} down`).join(", ")}}`
      : "";

  const action =
    parsed.key.kind === "keycode"
      ? `key code ${parsed.key.value}${usingClause}`
      : `keystroke "${escapeForApplescript(parsed.key.value)}"${usingClause}`;

  return `tell application "System Events"
  try
    ${action}
    return "wispr trigger sent"
  on error errMsg number errNum
    return "wispr trigger error " & errNum & ": " & errMsg
  end try
end tell`;
}

function escapeForApplescript(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export interface RunTriggerOptions {
  /**
   * Override the spawn implementation. Tests pass a stub so they
   * don't actually fork osascript. Defaults to `node:child_process`'s
   * `spawn`.
   */
  spawnImpl?: typeof nodeSpawn;
}

/**
 * Spawn `osascript` to run the built script. Detached + unref'd so
 * a slow AppleScript can't block the WS message loop, but stdout
 * and stderr are captured + logged so failures (most often: the
 * macOS keystroke-Accessibility grant) leave a paper trail.
 *
 * Mirrors `ghosttyFocus.runJump` 1:1.
 */
export function runTrigger(hotkey: ParsedHotkey | string, opts: RunTriggerOptions = {}): void {
  const script = buildAppleScript(hotkey);
  const spawnImpl = opts.spawnImpl ?? spawn;
  try {
    const proc = spawnImpl("osascript", ["-e", script], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`osascript: ${msg}`);
    });
    proc.stderr?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.log(`osascript stderr: ${msg}`);
    });
    proc.on("error", (err: Error) => {
      console.log(`osascript spawn error: ${err.message}`);
    });
    proc.unref();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`osascript spawn failed: ${message}`);
  }
}
