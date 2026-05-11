import { beforeEach, describe, expect, mock, test } from "bun:test";
import { StateStore } from "./stateStore";
import type { PendingPermission } from "./types";

const makeStore = () => new StateStore({ now: () => Date.now() });

describe("StateStore.register", () => {
  test("creates a session in idle state", () => {
    const store = makeStore();
    store.register({ sessionId: "s1", cwd: "/tmp/proj" });
    const session = store.get("s1");
    expect(session?.state).toBe("idle");
    expect(session?.cwd).toBe("/tmp/proj");
  });

  test("register is idempotent — re-registering same id updates lastActivityAt but keeps state", () => {
    let t = 1000;
    const store = new StateStore({ now: () => t });
    store.register({ sessionId: "s1", cwd: "/a" });
    store.update("s1", { state: "thinking" });
    t = 2000;
    store.register({ sessionId: "s1", cwd: "/a" });
    const session = store.get("s1");
    expect(session?.state).toBe("thinking");
    expect(session?.lastActivityAt).toBe(2000);
  });

  test("emits session:update on register", () => {
    const store = makeStore();
    const listener = mock();
    store.on("event", listener);
    store.register({ sessionId: "s1", cwd: "/tmp" });
    expect(listener).toHaveBeenCalledWith({
      type: "session:update",
      session: expect.objectContaining({ sessionId: "s1", state: "idle" }),
    });
  });
});

describe("StateStore.update", () => {
  test("updates state and emits event", () => {
    const store = makeStore();
    store.register({ sessionId: "s1", cwd: "/a" });
    const listener = mock();
    store.on("event", listener);
    store.update("s1", { state: "thinking" });
    expect(store.get("s1")?.state).toBe("thinking");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test("throws on unknown sessionId", () => {
    const store = makeStore();
    expect(() => store.update("ghost", { state: "done" })).toThrow(/unknown sessionId/);
  });

  test("setting pendingPermission emits permission:pending", () => {
    const store = makeStore();
    store.register({ sessionId: "s1", cwd: "/a" });
    const listener = mock();
    store.on("event", listener);
    const perm: PendingPermission = {
      toolName: "Bash",
      toolInput: { command: "ls" },
      hookEventName: "PreToolUse",
      respond: () => {},
    };
    store.update("s1", { state: "permission-pending", pendingPermission: perm });
    const events = listener.mock.calls.map((c) => c[0].type);
    expect(events).toContain("session:update");
    expect(events).toContain("permission:pending");
  });
});

describe("StateStore.remove", () => {
  test("removes session and emits session:remove", () => {
    const store = makeStore();
    store.register({ sessionId: "s1", cwd: "/a" });
    const listener = mock();
    store.on("event", listener);
    store.remove("s1");
    expect(store.get("s1")).toBeUndefined();
    expect(listener).toHaveBeenCalledWith({
      type: "session:remove",
      sessionId: "s1",
    });
  });

  test("remove on unknown id is a no-op", () => {
    const store = makeStore();
    const listener = mock();
    store.on("event", listener);
    store.remove("ghost");
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("StateStore.focus", () => {
  test("focusing sets focusedSessionId", () => {
    const store = makeStore();
    store.register({ sessionId: "s1", cwd: "/a" });
    store.focus("s1");
    expect(store.getFocused()).toBe("s1");
  });

  test("focusing unknown session throws", () => {
    const store = makeStore();
    expect(() => store.focus("ghost")).toThrow(/unknown sessionId/);
  });

  test("removing focused session clears focus", () => {
    const store = makeStore();
    store.register({ sessionId: "s1", cwd: "/a" });
    store.focus("s1");
    store.remove("s1");
    expect(store.getFocused()).toBeUndefined();
  });
});

describe("StateStore LRU eviction at MAX_SESSIONS", () => {
  test("(N+1)th registration evicts oldest-inactive session", () => {
    let t = 1000;
    const store = new StateStore({ now: () => t });
    for (let i = 0; i < 5; i++) {
      t += 10;
      store.register({ sessionId: `s${i}`, cwd: `/p${i}` });
    }
    // Bump s3's activity so it isn't the oldest.
    t += 100;
    store.update("s3", { state: "thinking" });
    t += 10;
    store.register({ sessionId: "s5", cwd: "/p5" });
    // s0 is now oldest-inactive.
    expect(store.get("s0")).toBeUndefined();
    expect(store.get("s3")).toBeDefined();
    expect(store.get("s5")).toBeDefined();
    expect(store.list()).toHaveLength(5);
  });

  test("eviction emits session:remove", () => {
    const store = makeStore();
    for (let i = 0; i < 5; i++) {
      store.register({ sessionId: `s${i}`, cwd: "/x" });
    }
    const listener = mock();
    store.on("event", listener);
    store.register({ sessionId: "s5", cwd: "/x" });
    const removed = listener.mock.calls.map((c) => c[0]).filter((e) => e.type === "session:remove");
    expect(removed).toHaveLength(1);
  });
});

describe("StateStore.list", () => {
  beforeEach(() => {});
  test("returns snapshots in registration order", () => {
    const store = makeStore();
    store.register({ sessionId: "s1", cwd: "/a" });
    store.register({ sessionId: "s2", cwd: "/b" });
    const list = store.list();
    expect(list.map((s) => s.sessionId)).toEqual(["s1", "s2"]);
    expect(list[0]).not.toHaveProperty("pendingPermission");
    expect(list[0]?.hasPendingPermission).toBe(false);
  });
});

describe("StateStore.recordStatuslineRateLimits", () => {
  test("returns 0 from getLastStatuslineRateLimitsAt before any snapshot recorded", () => {
    const store = makeStore();
    expect(store.getLastStatuslineRateLimitsAt()).toBe(0);
    expect(store.getAggregatedPlanSnapshot()).toBeNull();
  });

  test("records snapshot per session and stamps timestamp from the injected clock", () => {
    let t = 1_000;
    const store = new StateStore({ now: () => t });
    store.recordStatuslineRateLimits("s1", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 30, resetAt: null }],
      fetchedAt: 999,
    });
    expect(store.getLastStatuslineRateLimitsAt()).toBe(1_000);

    t = 5_000;
    store.recordStatuslineRateLimits("s2", {
      metrics: [
        { key: "fiveHour", label: "5h session", percentUsed: 55, resetAt: null },
        { key: "sevenDay", label: "7d all models", percentUsed: 12, resetAt: null },
      ],
      fetchedAt: 4999,
    });
    expect(store.getLastStatuslineRateLimitsAt()).toBe(5_000);
  });

  test("does not emit session events (broadcast is the server's responsibility)", () => {
    const store = makeStore();
    const listener = mock();
    store.on("event", listener);
    store.recordStatuslineRateLimits("s1", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 30, resetAt: null }],
      fetchedAt: 0,
    });
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("StateStore.getAggregatedPlanSnapshot", () => {
  test("returns null when no session has ever pushed", () => {
    const store = makeStore();
    expect(store.getAggregatedPlanSnapshot()).toBeNull();
  });

  test("single session passthrough — aggregator returns its metrics unchanged", () => {
    const store = new StateStore({ now: () => 7000 });
    store.recordStatuslineRateLimits("s1", {
      metrics: [
        { key: "fiveHour", label: "5h session", percentUsed: 44, resetAt: 1_746_920_100_000 },
      ],
      fetchedAt: 0,
    });
    const agg = store.getAggregatedPlanSnapshot();
    expect(agg?.metrics.length).toBe(1);
    expect(agg?.metrics[0]?.percentUsed).toBe(44);
    expect(agg?.metrics[0]?.resetAt).toBe(1_746_920_100_000);
    expect(agg?.fetchedAt).toBe(7000);
  });

  test("two sessions same window — picks MAX percentUsed per bucket", () => {
    const store = makeStore();
    const reset = 1_746_920_100_000;
    // s1 (started earlier) sees 12% of the 5h window
    store.recordStatuslineRateLimits("s1", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 12, resetAt: reset }],
      fetchedAt: 0,
    });
    // s2 (started later, after more usage) sees 44%
    store.recordStatuslineRateLimits("s2", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 44, resetAt: reset }],
      fetchedAt: 0,
    });
    // s3 (started latest) sees 74% — the truest current value
    store.recordStatuslineRateLimits("s3", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 74, resetAt: reset }],
      fetchedAt: 0,
    });
    const agg = store.getAggregatedPlanSnapshot();
    expect(agg?.metrics[0]?.percentUsed).toBe(74);
  });

  test("sessions in different windows — older window's data is dropped", () => {
    const store = makeStore();
    const oldWindowReset = 1_746_920_100_000;
    const newWindowReset = oldWindowReset + 5 * 60 * 60 * 1000;
    // Old session from previous window (its window has elapsed)
    store.recordStatuslineRateLimits("s-old", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 99, resetAt: oldWindowReset }],
      fetchedAt: 0,
    });
    // New session in the current window
    store.recordStatuslineRateLimits("s-new", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 8, resetAt: newWindowReset }],
      fetchedAt: 0,
    });
    const agg = store.getAggregatedPlanSnapshot();
    // Old window's 99% must be ignored even though it's higher.
    expect(agg?.metrics[0]?.percentUsed).toBe(8);
    expect(agg?.metrics[0]?.resetAt).toBe(newWindowReset);
  });

  test("aggregates per bucket independently (5h and 7d use different windows)", () => {
    const store = makeStore();
    store.recordStatuslineRateLimits("s1", {
      metrics: [
        { key: "fiveHour", label: "5h session", percentUsed: 44, resetAt: 100 },
        { key: "sevenDay", label: "7d all models", percentUsed: 5, resetAt: 2000 },
      ],
      fetchedAt: 0,
    });
    store.recordStatuslineRateLimits("s2", {
      metrics: [
        { key: "fiveHour", label: "5h session", percentUsed: 74, resetAt: 100 }, // same 5h
        { key: "sevenDay", label: "7d all models", percentUsed: 15, resetAt: 2000 }, // same 7d
      ],
      fetchedAt: 0,
    });
    const agg = store.getAggregatedPlanSnapshot();
    const fiveH = agg?.metrics.find((m) => m.key === "fiveHour");
    const sevenD = agg?.metrics.find((m) => m.key === "sevenDay");
    expect(fiveH?.percentUsed).toBe(74);
    expect(sevenD?.percentUsed).toBe(15);
  });

  test("null resetAt sessions are still aggregated when no other has a real timestamp", () => {
    // Edge case: rate_limits without resets_at (unlikely from real Claude Code
    // but the parser allows it). Falls back to plain max within the "null window."
    const store = makeStore();
    store.recordStatuslineRateLimits("s1", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 30, resetAt: null }],
      fetchedAt: 0,
    });
    store.recordStatuslineRateLimits("s2", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 55, resetAt: null }],
      fetchedAt: 0,
    });
    expect(store.getAggregatedPlanSnapshot()?.metrics[0]?.percentUsed).toBe(55);
  });

  test("session with real resetAt wins over session with null resetAt for the same key", () => {
    const store = makeStore();
    store.recordStatuslineRateLimits("s-null", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 99, resetAt: null }],
      fetchedAt: 0,
    });
    store.recordStatuslineRateLimits("s-dated", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 12, resetAt: 5000 }],
      fetchedAt: 0,
    });
    // The dated session represents the current window, even with lower %.
    const agg = store.getAggregatedPlanSnapshot();
    expect(agg?.metrics[0]?.percentUsed).toBe(12);
    expect(agg?.metrics[0]?.resetAt).toBe(5000);
  });

  test("subsequent push from same session id overwrites prior snapshot", () => {
    const store = makeStore();
    const reset = 1000;
    store.recordStatuslineRateLimits("s1", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 80, resetAt: reset }],
      fetchedAt: 0,
    });
    // Same session, NEW window (resets_at advanced)
    store.recordStatuslineRateLimits("s1", {
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 3, resetAt: reset + 10_000 }],
      fetchedAt: 0,
    });
    const agg = store.getAggregatedPlanSnapshot();
    expect(agg?.metrics[0]?.percentUsed).toBe(3);
    expect(agg?.metrics[0]?.resetAt).toBe(reset + 10_000);
  });
});
