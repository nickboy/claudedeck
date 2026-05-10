import { describe, expect, test } from "bun:test";
import { runTrigger } from "./wisprFlowTrigger";

describe("runTrigger", () => {
  test("invokes the injected spawn with `open wispr-flow://start-hands-free`", () => {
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

    runTrigger({ spawnImpl: fakeSpawn });

    expect(calls).toEqual([{ cmd: "open", args: ["wispr-flow://start-hands-free"] }]);
  });

  test("does not throw when spawn itself throws synchronously", () => {
    // Mirrors ghosttyFocus.runJump — the WS message loop must not
    // be taken down by a missing `open` binary or sandbox refusal.
    const fakeSpawn = (() => {
      throw new Error("ENOENT open");
    }) as unknown as typeof import("node:child_process").spawn;

    expect(() => runTrigger({ spawnImpl: fakeSpawn })).not.toThrow();
  });

  test("does not throw when the spawned process emits an error event", () => {
    // Process-level errors (e.g. Wispr Flow not installed → `open`
    // exits non-zero with an error message) are logged, not thrown.
    const fakeSpawn = (() => {
      const handlers: Record<string, (...args: unknown[]) => void> = {};
      return {
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: (event: string, cb: (...args: unknown[]) => void) => {
          handlers[event] = cb;
          if (event === "error") {
            // Fire synchronously to simulate immediate spawn failure.
            cb(new Error("spawn error"));
          }
        },
        unref: () => {},
      };
    }) as unknown as typeof import("node:child_process").spawn;

    expect(() => runTrigger({ spawnImpl: fakeSpawn })).not.toThrow();
  });
});
