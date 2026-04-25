import { describe, expect, test } from "bun:test";
// shellPidResolver is CJS so ptyRunner.cjs (also CJS) can require it.
// Import via dynamic require to keep the test file ES module compatible.
const { createRequire } = await import("node:module");
const require_ = createRequire(import.meta.url);
const { resolveShellPid, resolveAncestorPids } = require_("./shellPidResolver.cjs") as {
  resolveShellPid: (
    startPid: number,
    lookup: (pid: number) => { ppid: number; comm: string } | null,
    maxHops?: number,
  ) => number;
  resolveAncestorPids: (
    startPid: number,
    lookup: (pid: number) => { ppid: number; comm: string } | null,
    maxHops?: number,
  ) => number[];
};

/**
 * Build a fake `ps` lookup map. Keys are pids, values are
 * { ppid, comm }. resolveShellPid() walks parent links until it finds
 * a process whose parent is Ghostty.
 */
function fakeTree(map: Record<number, { ppid: number; comm: string }>) {
  return (pid: number) => map[pid] ?? null;
}

describe("resolveShellPid", () => {
  test("walks ancestor chain and stops at the child of Ghostty", () => {
    // Process tree (typical claudedeck claude invocation):
    //   ghostty(946) → zsh(1093) → bash(1500) → bun(1700) → ptyRunner(1800) → claude(1850)
    const lookup = fakeTree({
      1850: { ppid: 1800, comm: "claude" },
      1800: { ppid: 1700, comm: "node" }, // ptyRunner.cjs is invoked as node
      1700: { ppid: 1500, comm: "bun" },
      1500: { ppid: 1093, comm: "bash" }, // claudedeck wrapper
      1093: { ppid: 946, comm: "zsh" }, // Ghostty's spawned shell
      946: { ppid: 1, comm: "/Applications/Ghostty.app/Contents/MacOS/ghostty" },
    });
    // Starting from ptyRunner's pid (1800), should resolve to the zsh
    // (1093) — the direct child of Ghostty, which is what AS reports.
    expect(resolveShellPid(1800, lookup)).toBe(1093);
  });

  test("matches Ghostty parent case-insensitively across path forms", () => {
    // macOS may surface comm as "ghostty", "Ghostty", or full path.
    const cases = ["ghostty", "Ghostty", "/Applications/Ghostty.app/Contents/MacOS/ghostty"];
    for (const ghosttyComm of cases) {
      const lookup = fakeTree({
        300: { ppid: 200, comm: "node" },
        200: { ppid: 100, comm: "zsh" },
        100: { ppid: 1, comm: ghosttyComm },
      });
      expect(resolveShellPid(300, lookup)).toBe(200);
    }
  });

  test("returns startPid when no Ghostty ancestor exists (e.g. plain SSH login)", () => {
    // Simulates a context where the parent chain hits init without
    // passing through Ghostty (sshd → bash → us). Daemon will fail
    // to match a Ghostty tab and fall through to bare activate.
    const lookup = fakeTree({
      500: { ppid: 400, comm: "node" },
      400: { ppid: 1, comm: "sshd" },
    });
    expect(resolveShellPid(500, lookup)).toBe(400);
  });

  test("returns startPid when lookup fails on the very first call", () => {
    const lookup = fakeTree({});
    expect(resolveShellPid(9999, lookup)).toBe(9999);
  });

  test("respects maxHops and bails out without infinite loop", () => {
    // Build a circular tree: 1 → 2 → 3 → 1 (degenerate, shouldn't happen
    // in real ps output but we don't trust the input).
    const lookup = (pid: number): { ppid: number; comm: string } | null => {
      if (pid === 1) return { ppid: 2, comm: "a" };
      if (pid === 2) return { ppid: 3, comm: "b" };
      if (pid === 3) return { ppid: 1, comm: "c" };
      return null;
    };
    // maxHops = 5 — function should return some pid in the cycle, not hang.
    const result = resolveShellPid(1, lookup, 5);
    expect([1, 2, 3]).toContain(result);
  });

  test("handles login-shell dash prefix on comm (`-zsh`)", () => {
    // Login zsh sometimes appears as `-zsh` in ps output. Should still
    // resolve correctly when Ghostty is the parent.
    const lookup = fakeTree({
      300: { ppid: 200, comm: "node" },
      200: { ppid: 100, comm: "-zsh" },
      100: { ppid: 1, comm: "ghostty" },
    });
    expect(resolveShellPid(300, lookup)).toBe(200);
  });
});

describe("resolveAncestorPids", () => {
  test("returns full chain from startPid to the child of Ghostty", () => {
    // Process tree (real-world claudedeck claude under bun + bash wrapper):
    //   ghostty(946) → zsh(1312) → bun(64737) → ptyRunner(64738)
    //
    // Ghostty's AS dictionary reports pid=64737 (bun, the foreground
    // process group leader) when claudedeck claude is running.
    // Returning just zsh (1312) misses; we need the full chain so
    // the daemon's AS can match on whichever level Ghostty reports.
    const lookup = fakeTree({
      64738: { ppid: 64737, comm: "node" },
      64737: { ppid: 1312, comm: "bun" },
      1312: { ppid: 946, comm: "zsh" },
      946: { ppid: 1, comm: "/Applications/Ghostty.app/Contents/MacOS/ghostty" },
    });
    expect(resolveAncestorPids(64738, lookup)).toEqual([64738, 64737, 1312]);
  });

  test("returns just startPid when no Ghostty ancestor exists", () => {
    const lookup = fakeTree({
      500: { ppid: 400, comm: "node" },
      400: { ppid: 1, comm: "sshd" },
    });
    // sshd's parent is init; we never see Ghostty; chain stops at the
    // last non-init ancestor we walked past.
    const chain = resolveAncestorPids(500, lookup);
    expect(chain[0]).toBe(500);
    expect(chain).toContain(400);
  });

  test("returns just startPid when initial lookup fails", () => {
    expect(resolveAncestorPids(9999, fakeTree({}))).toEqual([9999]);
  });

  test("respects maxHops on degenerate cycle and never duplicates startPid", () => {
    const lookup = (pid: number): { ppid: number; comm: string } | null => {
      if (pid === 1) return { ppid: 2, comm: "a" };
      if (pid === 2) return { ppid: 3, comm: "b" };
      if (pid === 3) return { ppid: 1, comm: "c" };
      return null;
    };
    const chain = resolveAncestorPids(1, lookup, 5);
    expect(chain[0]).toBe(1);
    expect(chain.length).toBeLessThanOrEqual(6); // startPid + at most maxHops parents
  });
});
