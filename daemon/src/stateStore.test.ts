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
    expect(store.getLatestPlanSnapshot()).toBeNull();
  });

  test("records snapshot and stamps timestamp from the injected clock", () => {
    let t = 1_000;
    const store = new StateStore({ now: () => t });
    store.recordStatuslineRateLimits({
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 30, resetAt: null }],
      fetchedAt: 999,
    });
    expect(store.getLastStatuslineRateLimitsAt()).toBe(1_000);
    expect(store.getLatestPlanSnapshot()?.metrics.length).toBe(1);

    // Subsequent record at later clock value updates monotonically.
    t = 5_000;
    store.recordStatuslineRateLimits({
      metrics: [
        { key: "fiveHour", label: "5h session", percentUsed: 55, resetAt: null },
        { key: "sevenDay", label: "7d all models", percentUsed: 12, resetAt: null },
      ],
      fetchedAt: 4999,
    });
    expect(store.getLastStatuslineRateLimitsAt()).toBe(5_000);
    expect(store.getLatestPlanSnapshot()?.metrics.length).toBe(2);
    expect(store.getLatestPlanSnapshot()?.metrics[0]?.percentUsed).toBe(55);
  });

  test("does not emit session events (broadcast is the server's responsibility)", () => {
    const store = makeStore();
    const listener = mock();
    store.on("event", listener);
    store.recordStatuslineRateLimits({
      metrics: [{ key: "fiveHour", label: "5h session", percentUsed: 30, resetAt: null }],
      fetchedAt: 0,
    });
    expect(listener).not.toHaveBeenCalled();
  });
});
