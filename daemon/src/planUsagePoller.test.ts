import { describe, expect, test } from "bun:test";
import { PlanUsagePoller } from "./planUsagePoller";
import type { PlanUsageSnapshot } from "./types";

/**
 * Minimal fake timer so we can drive tick() manually instead of waiting for
 * real `setInterval`. We collect the callback registered by the poller and
 * expose a `tick()` helper that invokes it.
 */
function makeFakeTimers(): {
  setIntervalImpl: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearIntervalImpl: (h: ReturnType<typeof setTimeout>) => void;
  callCount: () => number;
  intervalMs: () => number | undefined;
  tick: () => Promise<void>;
  cleared: () => boolean;
} {
  let cb: (() => void) | null = null;
  let lastMs: number | undefined;
  let clearedFlag = false;
  let calls = 0;
  // A sentinel handle (we don't need a real one, just something truthy).
  const handle = { dummy: true } as unknown as ReturnType<typeof setTimeout>;
  return {
    setIntervalImpl: (fn, ms) => {
      cb = fn;
      lastMs = ms;
      calls += 1;
      return handle;
    },
    clearIntervalImpl: (h) => {
      void h;
      clearedFlag = true;
    },
    callCount: () => calls,
    intervalMs: () => lastMs,
    tick: async () => {
      if (!cb) throw new Error("interval never registered");
      await cb();
    },
    cleared: () => clearedFlag,
  };
}

const sampleSnapshot: PlanUsageSnapshot = {
  metrics: [
    { key: "fiveHour", label: "5h session", percentUsed: 10, resetAt: null },
    { key: "sevenDay", label: "Weekly all", percentUsed: 20, resetAt: null },
    { key: "extraUsage", label: "Weekly Sonnet", percentUsed: 30, resetAt: null },
  ],
  fetchedAt: 111,
};

describe("PlanUsagePoller", () => {
  test("start() polls immediately and schedules an interval (no cookie gate)", async () => {
    // Regression: an earlier version refused to start polling when
    // ~/.claudedeck/cookie was absent. The cookie file is vestigial —
    // the production fetcher reads from macOS Keychain — so the poller
    // must always start as long as the fetcher is provided.
    const timers = makeFakeTimers();
    let fetcherCalls = 0;
    const poller = new PlanUsagePoller({
      fetcher: async () => {
        fetcherCalls += 1;
        return sampleSnapshot;
      },
      intervalMs: 42_000,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });

    const updates: PlanUsageSnapshot[] = [];
    poller.on("update", (snapshot: PlanUsageSnapshot) => updates.push(snapshot));

    poller.start();
    // Let the immediate-poll microtask settle.
    await new Promise((r) => setTimeout(r, 0));

    expect(timers.callCount()).toBe(1);
    expect(timers.intervalMs()).toBe(42_000);
    expect(fetcherCalls).toBe(1);
    expect(updates.length).toBe(1);
    expect(updates[0]?.metrics.length).toBe(3);

    // Driving the interval produces another fetch.
    await timers.tick();
    expect(fetcherCalls).toBe(2);
    expect(updates.length).toBe(2);
  });

  test("fetcher receives an empty cookie string (production fetcher ignores it)", async () => {
    // The legacy fetcher signature `(cookie: string) => …` is preserved
    // for backward compatibility, but new code shouldn't depend on the
    // value. Make sure we hand in the empty string explicitly.
    const timers = makeFakeTimers();
    const seenCookies: string[] = [];
    const poller = new PlanUsagePoller({
      fetcher: async (cookie: string) => {
        seenCookies.push(cookie);
        return sampleSnapshot;
      },
      intervalMs: 1000,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 0));
    await timers.tick();
    expect(seenCookies).toEqual(["", ""]);
  });

  test("fetcher returning `{error}` emits `error` and keeps polling", async () => {
    const timers = makeFakeTimers();
    let call = 0;
    const poller = new PlanUsagePoller({
      fetcher: async () => {
        call += 1;
        return call === 1 ? { error: "first failed" } : sampleSnapshot;
      },
      intervalMs: 1000,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });

    const errors: string[] = [];
    const updates: PlanUsageSnapshot[] = [];
    poller.on("error", (r: string) => errors.push(r));
    poller.on("update", (s: PlanUsageSnapshot) => updates.push(s));

    poller.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toEqual(["first failed"]);
    expect(updates.length).toBe(0);

    await timers.tick();
    expect(updates.length).toBe(1);
    expect(errors.length).toBe(1);
  });

  test("fetcher throwing becomes an `error` emission (not an uncaught rejection)", async () => {
    const timers = makeFakeTimers();
    const poller = new PlanUsagePoller({
      fetcher: async () => {
        throw new Error("network down");
      },
      intervalMs: 1000,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });

    const errors: string[] = [];
    poller.on("error", (r: string) => errors.push(r));

    poller.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/network down/);
  });

  test("stop() clears the interval", async () => {
    const timers = makeFakeTimers();
    const poller = new PlanUsagePoller({
      fetcher: async () => sampleSnapshot,
      intervalMs: 1000,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(timers.cleared()).toBe(false);
    poller.stop();
    expect(timers.cleared()).toBe(true);
  });

  test("stop() before start() is a no-op", () => {
    const timers = makeFakeTimers();
    const poller = new PlanUsagePoller({
      fetcher: async () => sampleSnapshot,
      intervalMs: 1000,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });
    expect(() => poller.stop()).not.toThrow();
  });

  test("start() ignores a second call while already running", async () => {
    const timers = makeFakeTimers();
    const poller = new PlanUsagePoller({
      fetcher: async () => sampleSnapshot,
      intervalMs: 1000,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });
    poller.start();
    poller.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(timers.callCount()).toBe(1);
  });
});
