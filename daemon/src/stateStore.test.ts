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

describe("StateStore LRU eviction at 10 sessions", () => {
  test("11th registration evicts oldest-inactive session", () => {
    let t = 1000;
    const store = new StateStore({ now: () => t });
    for (let i = 0; i < 10; i++) {
      t += 10;
      store.register({ sessionId: `s${i}`, cwd: `/p${i}` });
    }
    // Bump s5's activity so it isn't the oldest.
    t += 100;
    store.update("s5", { state: "thinking" });
    t += 10;
    store.register({ sessionId: "s10", cwd: "/p10" });
    // s0 is now oldest-inactive.
    expect(store.get("s0")).toBeUndefined();
    expect(store.get("s5")).toBeDefined();
    expect(store.get("s10")).toBeDefined();
    expect(store.list()).toHaveLength(10);
  });

  test("eviction emits session:remove", () => {
    const store = makeStore();
    for (let i = 0; i < 10; i++) {
      store.register({ sessionId: `s${i}`, cwd: "/x" });
    }
    const listener = mock();
    store.on("event", listener);
    store.register({ sessionId: "s10", cwd: "/x" });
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
