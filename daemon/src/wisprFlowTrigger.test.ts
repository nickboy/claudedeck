import { describe, expect, test } from "bun:test";
import { buildAppleScript, parseHotkey, runTrigger } from "./wisprFlowTrigger";

describe("parseHotkey", () => {
  test("parses ctrl+opt+space (the new default) into char + two modifiers", () => {
    expect(parseHotkey("ctrl+opt+space")).toEqual({
      modifiers: ["control", "option"],
      key: { kind: "char", value: " " },
    });
  });

  test("recognizes alias tokens (cmd / alt / option / control)", () => {
    expect(parseHotkey("cmd+shift+v")).toEqual({
      modifiers: ["command", "shift"],
      key: { kind: "char", value: "v" },
    });
    expect(parseHotkey("alt+w")).toEqual({
      modifiers: ["option"],
      key: { kind: "char", value: "w" },
    });
    expect(parseHotkey("control+option+space")).toEqual({
      modifiers: ["control", "option"],
      key: { kind: "char", value: " " },
    });
  });

  test("function keys map to their macOS virtual keycode", () => {
    expect(parseHotkey("f19").key).toEqual({ kind: "keycode", value: 80 });
    expect(parseHotkey("f18").key).toEqual({ kind: "keycode", value: 79 });
    expect(parseHotkey("f1").key).toEqual({ kind: "keycode", value: 122 });
  });

  test("function keys can carry modifiers", () => {
    expect(parseHotkey("ctrl+f19")).toEqual({
      modifiers: ["control"],
      key: { kind: "keycode", value: 80 },
    });
  });

  test("dedupes repeated modifier tokens", () => {
    expect(parseHotkey("ctrl+control+space").modifiers).toEqual(["control"]);
  });

  test("is case-insensitive and tolerates spaces around tokens", () => {
    expect(parseHotkey("Ctrl + Opt + Space")).toEqual({
      modifiers: ["control", "option"],
      key: { kind: "char", value: " " },
    });
  });

  test("rejects empty input", () => {
    expect(() => parseHotkey("")).toThrow(/non-empty/);
    expect(() => parseHotkey("   ")).toThrow(/non-empty/);
  });

  test("rejects modifier-only combos (no key to press)", () => {
    expect(() => parseHotkey("ctrl+shift")).toThrow(/non-modifier/);
  });

  test("rejects multiple non-modifier keys", () => {
    expect(() => parseHotkey("ctrl+a+b")).toThrow(/multiple/);
  });

  test("rejects unknown tokens (typos)", () => {
    expect(() => parseHotkey("controll+space")).toThrow(/unrecognized/);
    expect(() => parseHotkey("ctrl+escape")).toThrow(/unrecognized/);
  });
});

describe("buildAppleScript", () => {
  test("emits keystroke + using-clause for char keys", () => {
    const script = buildAppleScript("ctrl+opt+space");
    expect(script).toContain('tell application "System Events"');
    expect(script).toContain('keystroke " " using {control down, option down}');
  });

  test("emits key code + using-clause for function keys", () => {
    const script = buildAppleScript("ctrl+f19");
    expect(script).toContain("key code 80 using {control down}");
  });

  test("omits using-clause when there are no modifiers", () => {
    // (Not a recommended hotkey — Wispr Flow requires a modifier —
    // but the AppleScript builder shouldn't silently inject one.)
    const script = buildAppleScript("f19");
    expect(script).toContain("key code 80");
    expect(script).not.toContain("using {");
  });

  test("wraps the action in try/on error so failures hit stdout", () => {
    const script = buildAppleScript("ctrl+opt+space");
    expect(script).toContain("on error");
    expect(script).toContain("wispr trigger error");
  });

  test("escapes embedded quotes and backslashes in char keys", () => {
    // Backslash and double-quote are the only chars that break
    // AppleScript string literals; a paranoid override like
    // `cmd+\` would otherwise produce a syntax error.
    const script = buildAppleScript({
      modifiers: ["command"],
      key: { kind: "char", value: '"' },
    });
    expect(script).toContain('keystroke "\\""');
  });

  test("accepts a pre-parsed struct (no double-parse)", () => {
    const parsed = parseHotkey("ctrl+opt+space");
    expect(buildAppleScript(parsed)).toBe(buildAppleScript("ctrl+opt+space"));
  });
});

describe("runTrigger", () => {
  test("invokes the injected spawn with osascript + the built script", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const fakeSpawn = ((cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return {
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: () => {},
        unref: () => {},
      };
    }) as unknown as typeof import("node:child_process").spawn;

    runTrigger("ctrl+opt+space", { spawnImpl: fakeSpawn });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe("osascript");
    expect(calls[0]?.args[0]).toBe("-e");
    expect(calls[0]?.args[1]).toContain('keystroke " " using {control down, option down}');
  });

  test("does not throw when spawn itself throws synchronously", () => {
    const fakeSpawn = (() => {
      throw new Error("ENOENT osascript");
    }) as unknown as typeof import("node:child_process").spawn;
    expect(() => runTrigger("ctrl+opt+space", { spawnImpl: fakeSpawn })).not.toThrow();
  });
});
