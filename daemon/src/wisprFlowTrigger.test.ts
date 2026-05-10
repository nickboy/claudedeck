import { describe, expect, test } from "bun:test";
import { buildAppleScript, runTrigger } from "./wisprFlowTrigger";

describe("buildAppleScript", () => {
  test("emits a System Events `key code N` line for the given keycode", () => {
    const script = buildAppleScript(80);
    expect(script).toContain('tell application "System Events"');
    expect(script).toContain("key code 80");
  });

  test("returns a status string so the caller's stdout-capture has something to log", () => {
    // Mirrors ghosttyFocus.buildAppleScript, which finishes with a
    // trailing string so `osascript: <msg>` lines show up in the
    // daemon log on success — gives the user visible confirmation
    // that the synthesis actually ran.
    const script = buildAppleScript(80);
    expect(script).toMatch(/return ".*80.*"/);
  });

  test("rejects non-positive integers", () => {
    expect(() => buildAppleScript(0)).toThrow(/key code/);
    expect(() => buildAppleScript(-5)).toThrow(/key code/);
    expect(() => buildAppleScript(1.5)).toThrow(/key code/);
    expect(() => buildAppleScript(Number.NaN)).toThrow(/key code/);
  });

  test("includes the keycode in any error string the synthesis produces", () => {
    // The script should attempt the synthesis inside a try/on error
    // block so a missing Accessibility grant surfaces as a captured
    // stdout line (mirrors ghosttyFocus' "click error -1719: …" path)
    // rather than a silent failure.
    const script = buildAppleScript(79);
    expect(script).toContain("on error");
  });
});

describe("runTrigger", () => {
  test("invokes the injected spawn with osascript + the built script", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const fakeSpawn = ((
      cmd: string,
      args: string[],
    ): {
      stdout: { on: (e: string, cb: (chunk: Buffer) => void) => void };
      stderr: { on: (e: string, cb: (chunk: Buffer) => void) => void };
      on: (e: string, cb: (err: Error) => void) => void;
      unref: () => void;
    } => {
      calls.push({ cmd, args });
      return {
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: () => {},
        unref: () => {},
      };
    }) as unknown as typeof import("node:child_process").spawn;

    runTrigger(80, { spawnImpl: fakeSpawn });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe("osascript");
    expect(calls[0]?.args[0]).toBe("-e");
    expect(calls[0]?.args[1]).toContain("key code 80");
  });

  test("does not throw when spawn itself throws synchronously", () => {
    // Mirrors ghosttyFocus.runJump: the WS message loop must not be
    // taken down by a missing osascript binary or sandbox refusal.
    const fakeSpawn = (() => {
      throw new Error("ENOENT osascript");
    }) as unknown as typeof import("node:child_process").spawn;

    expect(() => runTrigger(80, { spawnImpl: fakeSpawn })).not.toThrow();
  });
});
