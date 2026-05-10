import { describe, expect, test } from "bun:test";
import { ARROW_KEY_CODES, runArrowKey } from "./arrowKeyTrigger";

describe("ARROW_KEY_CODES", () => {
  test("matches HIToolbox kVK_* values for up/down/left/right + return", () => {
    // Sourced from Carbon HIToolbox/Events.h. Compile-time constants
    // for production code; assert here so a typo in the table can't
    // ship undetected.
    expect(ARROW_KEY_CODES.up).toBe(126);
    expect(ARROW_KEY_CODES.down).toBe(125);
    expect(ARROW_KEY_CODES.left).toBe(123);
    expect(ARROW_KEY_CODES.right).toBe(124);
    // kVK_Return — submits Claude Code prompts. Despite the "arrow"
    // module name, this is the simplest place to put a synth-keystroke
    // alongside the existing arrows.
    expect(ARROW_KEY_CODES.enter).toBe(36);
  });
});

describe("runArrowKey", () => {
  test("up synthesizes `osascript -e ... key code 126`", () => {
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

    runArrowKey("up", { spawnImpl: fakeSpawn });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe("osascript");
    expect(calls[0]?.args[0]).toBe("-e");
    expect(calls[0]?.args[1]).toContain("key code 126");
  });

  test("down synthesizes `osascript -e ... key code 125`", () => {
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

    runArrowKey("down", { spawnImpl: fakeSpawn });

    expect(calls[0]?.args[1]).toContain("key code 125");
  });

  test("enter synthesizes `osascript -e ... key code 36`", () => {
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

    runArrowKey("enter", { spawnImpl: fakeSpawn });

    expect(calls[0]?.args[1]).toContain("key code 36");
  });

  test("does not throw when spawn itself throws synchronously", () => {
    // Mirrors ghosttyFocus.runJump — the WS message loop must not
    // be taken down by a missing osascript binary.
    const fakeSpawn = (() => {
      throw new Error("ENOENT osascript");
    }) as unknown as typeof import("node:child_process").spawn;
    expect(() => runArrowKey("up", { spawnImpl: fakeSpawn })).not.toThrow();
  });

  test("does not throw when the spawned process emits an error event", () => {
    const fakeSpawn = (() => {
      return {
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: (event: string, cb: (...args: unknown[]) => void) => {
          if (event === "error") cb(new Error("spawn error"));
        },
        unref: () => {},
      };
    }) as unknown as typeof import("node:child_process").spawn;
    expect(() => runArrowKey("down", { spawnImpl: fakeSpawn })).not.toThrow();
  });
});
