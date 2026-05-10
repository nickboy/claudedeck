import { describe, expect, mock, test } from "bun:test";
import type { SessionSnapshot, SessionState } from "../../daemon/src/types";
import { SessionSlotManager } from "./sessionSlots";

const makeSnap = (
  sessionId: string,
  lastActivityAt: number,
  overrides: Partial<SessionSnapshot> = {},
): SessionSnapshot => ({
  sessionId,
  cwd: `/tmp/${sessionId}`,
  state: "idle" satisfies SessionState,
  startedAt: lastActivityAt,
  lastActivityAt,
  hasPendingPermission: false,
  linked: true,
  ...overrides,
});

const makeMgr = (maxSlots?: number) => new SessionSlotManager({ now: () => Date.now(), maxSlots });

describe("SessionSlotManager.upsert", () => {
  test("inserts a new session into the first slot", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    expect(mgr.slotOf("s1")).toBe(0);
    expect(mgr.sessionAt(0)?.sessionId).toBe("s1");
    expect(mgr.size()).toBe(1);
  });

  test("inserts subsequent sessions into incrementing slots", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    mgr.upsert(makeSnap("s2", 110));
    mgr.upsert(makeSnap("s3", 120));
    expect(mgr.slotOf("s1")).toBe(0);
    expect(mgr.slotOf("s2")).toBe(1);
    expect(mgr.slotOf("s3")).toBe(2);
  });

  test("upsert of existing session updates in place without changing its slot", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    mgr.upsert(makeSnap("s2", 110));
    mgr.upsert(makeSnap("s3", 120));
    mgr.upsert(makeSnap("s2", 200, { state: "thinking" }));
    expect(mgr.slotOf("s2")).toBe(1);
    expect(mgr.sessionAt(1)?.state).toBe("thinking");
    expect(mgr.sessionAt(1)?.lastActivityAt).toBe(200);
    expect(mgr.size()).toBe(3);
  });
});

describe("SessionSlotManager.remove", () => {
  test("removes a tracked session and frees the slot", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    mgr.upsert(makeSnap("s2", 110));
    mgr.remove("s1");
    expect(mgr.slotOf("s1")).toBeUndefined();
    // s2 shifts up to slot 0 (insertion order without s1).
    expect(mgr.slotOf("s2")).toBe(0);
    expect(mgr.size()).toBe(1);
  });

  test("remove of unknown sessionId is a no-op", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    mgr.remove("ghost");
    expect(mgr.size()).toBe(1);
    expect(mgr.slotOf("s1")).toBe(0);
  });
});

describe("SessionSlotManager.slotOf / sessionAt", () => {
  test("slotOf returns undefined for untracked sessionId", () => {
    const mgr = makeMgr();
    expect(mgr.slotOf("nope")).toBeUndefined();
  });

  test("sessionAt returns undefined when slot is empty", () => {
    const mgr = makeMgr();
    expect(mgr.sessionAt(0)).toBeUndefined();
    mgr.upsert(makeSnap("s1", 100));
    expect(mgr.sessionAt(0)?.sessionId).toBe("s1");
    expect(mgr.sessionAt(1)).toBeUndefined();
  });

  test("sessionAt returns undefined for out-of-range slot index", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    expect(mgr.sessionAt(-1)).toBeUndefined();
    expect(mgr.sessionAt(10)).toBeUndefined();
    expect(mgr.sessionAt(99)).toBeUndefined();
  });
});

describe("SessionSlotManager LRU eviction", () => {
  test("eviction drops the least-recently-active session when full", () => {
    const mgr = makeMgr();
    // Cap is MAX_SESSIONS = 5 after the layout overhaul.
    for (let i = 0; i < 5; i++) {
      // s0 is oldest, s4 is newest.
      mgr.upsert(makeSnap(`s${i}`, 100 + i * 10));
    }
    expect(mgr.size()).toBe(5);
    mgr.upsert(makeSnap("s5", 500));
    expect(mgr.slotOf("s0")).toBeUndefined();
    expect(mgr.slotOf("s5")).toBeDefined();
    expect(mgr.size()).toBe(5);
  });

  test("eviction emits the 'evicted' event with the dropped sessionId", () => {
    const mgr = makeMgr();
    for (let i = 0; i < 5; i++) {
      mgr.upsert(makeSnap(`s${i}`, 100 + i * 10));
    }
    const listener = mock();
    mgr.on("evicted", listener);
    mgr.upsert(makeSnap("s5", 500));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith("s0");
  });

  test("eviction respects custom maxSlots cap", () => {
    const mgr = makeMgr(3);
    mgr.upsert(makeSnap("s1", 100));
    mgr.upsert(makeSnap("s2", 110));
    mgr.upsert(makeSnap("s3", 120));
    const evicted: string[] = [];
    mgr.on("evicted", (id: string) => evicted.push(id));
    mgr.upsert(makeSnap("s4", 200));
    expect(evicted).toEqual(["s1"]);
    expect(mgr.size()).toBe(3);
  });

  test("updating an existing session refreshes its lastActivityAt so it survives eviction", () => {
    const mgr = makeMgr();
    for (let i = 0; i < 5; i++) {
      mgr.upsert(makeSnap(`s${i}`, 100 + i * 10));
    }
    // Touch s0 so it's no longer the oldest.
    mgr.upsert(makeSnap("s0", 999));
    mgr.upsert(makeSnap("s5", 1000));
    expect(mgr.slotOf("s0")).toBeDefined();
    // s1 was next-oldest → evicted.
    expect(mgr.slotOf("s1")).toBeUndefined();
    expect(mgr.slotOf("s5")).toBeDefined();
  });

  test("upsert on a non-full manager does NOT emit evicted", () => {
    const mgr = makeMgr();
    const listener = mock();
    mgr.on("evicted", listener);
    mgr.upsert(makeSnap("s1", 100));
    mgr.upsert(makeSnap("s1", 200)); // update, not insert
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("SessionSlotManager.list", () => {
  test("returns snapshots in insertion order", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("a", 1));
    mgr.upsert(makeSnap("b", 2));
    mgr.upsert(makeSnap("c", 3));
    expect(mgr.list().map((s) => s.sessionId)).toEqual(["a", "b", "c"]);
  });
});

describe("SessionSlotManager clock injection", () => {
  test("constructs with injected clock without error", () => {
    let t = 0;
    const mgr = new SessionSlotManager({ now: () => ++t, maxSlots: 2 });
    mgr.upsert(makeSnap("s1", 10));
    mgr.upsert(makeSnap("s2", 20));
    mgr.upsert(makeSnap("s3", 30)); // triggers eviction → clock consulted
    expect(t).toBeGreaterThan(0);
    expect(mgr.size()).toBe(2);
  });
});

describe("SessionSlotManager.clear", () => {
  test("drops all sessions and resets size to 0", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    mgr.upsert(makeSnap("s2", 110));
    expect(mgr.size()).toBe(2);
    mgr.clear();
    expect(mgr.size()).toBe(0);
    expect(mgr.list()).toEqual([]);
    expect(mgr.slotOf("s1")).toBeUndefined();
    expect(mgr.sessionAt(0)).toBeUndefined();
  });

  test("does not emit 'evicted' (clear is intentional, not an eviction)", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    const onEvicted = mock(() => {});
    mgr.on("evicted", onEvicted);
    mgr.clear();
    expect(onEvicted).not.toHaveBeenCalled();
  });

  test("clear() on empty manager is a no-op", () => {
    const mgr = makeMgr();
    expect(() => mgr.clear()).not.toThrow();
    expect(mgr.size()).toBe(0);
  });

  test("after clear, can re-upsert sessions and they take slot 0 again", () => {
    const mgr = makeMgr();
    mgr.upsert(makeSnap("s1", 100));
    mgr.upsert(makeSnap("s2", 110));
    mgr.clear();
    mgr.upsert(makeSnap("s3", 200));
    expect(mgr.slotOf("s3")).toBe(0);
  });
});
