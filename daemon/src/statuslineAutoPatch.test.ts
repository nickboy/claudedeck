import { describe, expect, test } from "bun:test";
import { StatuslineAutoPatcher } from "./statuslineAutoPatch";

describe("StatuslineAutoPatcher", () => {
  test("calls the injected patcher with the cwd and configured script path", () => {
    const calls: Array<{ projectRoot: string; scriptPath: string }> = [];
    const fakePatcher = (
      projectRoot: string,
      scriptPath: string,
    ): "patched" | "skipped" | "noop" | "no-file" => {
      calls.push({ projectRoot, scriptPath });
      return "patched";
    };
    const patcher = new StatuslineAutoPatcher({
      scriptPath: "/test/claudedeck-statusline",
      patcher: fakePatcher,
    });

    patcher.maybePatch("/Users/nick/myproj");

    expect(calls).toEqual([
      { projectRoot: "/Users/nick/myproj", scriptPath: "/test/claudedeck-statusline" },
    ]);
  });

  test("dedupes — same cwd seen twice only invokes patcher once", () => {
    let calls = 0;
    const patcher = new StatuslineAutoPatcher({
      scriptPath: "/x",
      patcher: () => {
        calls += 1;
        return "patched";
      },
    });
    patcher.maybePatch("/p1");
    patcher.maybePatch("/p1");
    patcher.maybePatch("/p1");
    expect(calls).toBe(1);
  });

  test("different cwds each get their own patcher call", () => {
    let calls = 0;
    const patcher = new StatuslineAutoPatcher({
      scriptPath: "/x",
      patcher: () => {
        calls += 1;
        return "patched";
      },
    });
    patcher.maybePatch("/p1");
    patcher.maybePatch("/p2");
    patcher.maybePatch("/p3");
    expect(calls).toBe(3);
  });

  test("empty cwd is a cached no-op (never invokes patcher)", () => {
    let calls = 0;
    const patcher = new StatuslineAutoPatcher({
      scriptPath: "/x",
      patcher: () => {
        calls += 1;
        return "patched";
      },
    });
    expect(patcher.maybePatch("")).toBe("cached");
    expect(calls).toBe(0);
  });

  test("second-time-same-cwd returns `cached`", () => {
    const patcher = new StatuslineAutoPatcher({
      scriptPath: "/x",
      patcher: () => "patched",
    });
    expect(patcher.maybePatch("/p1")).toBe("patched");
    expect(patcher.maybePatch("/p1")).toBe("cached");
  });

  test("`no-file` result still counts as 'seen' so we don't re-check on every hook", () => {
    let calls = 0;
    const patcher = new StatuslineAutoPatcher({
      scriptPath: "/x",
      patcher: () => {
        calls += 1;
        return "no-file"; // project doesn't have settings.local.json
      },
    });
    patcher.maybePatch("/p1");
    patcher.maybePatch("/p1"); // should NOT re-read filesystem
    expect(calls).toBe(1);
  });
});
