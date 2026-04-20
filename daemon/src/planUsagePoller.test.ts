import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlanUsagePoller } from "./planUsagePoller";
import type { PlanUsageSnapshot } from "./types";

let dir: string;
let cookiePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-poller-"));
  cookiePath = join(dir, "cookie");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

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
    { key: "session5h", label: "5h session", percentUsed: 10, resetAt: null },
    { key: "weeklyAll", label: "Weekly all", percentUsed: 20, resetAt: null },
    { key: "weeklySonnet", label: "Weekly Sonnet", percentUsed: 30, resetAt: null },
    { key: "weeklyDesign", label: "Weekly Design", percentUsed: 40, resetAt: null },
    { key: "dailyRoutines", label: "Daily routines", percentUsed: 50, resetAt: null },
  ],
  fetchedAt: 111,
};

describe("PlanUsagePoller", () => {
  test("start() without a cookie file emits `error` and does NOT schedule a poll", async () => {
    const timers = makeFakeTimers();
    let fetcherCalls = 0;
    const poller = new PlanUsagePoller({
      fetcher: async () => {
        fetcherCalls += 1;
        return { error: "should not be called" };
      },
      intervalMs: 60_000,
      cookiePath,
      clock: () => 1234,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });

    const errors: string[] = [];
    poller.on("error", (reason: string) => errors.push(reason));

    poller.start();
    // Let any microtasks (the awaited read) settle.
    await new Promise((r) => setTimeout(r, 0));

    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/cookie/i);
    expect(timers.callCount()).toBe(0);
    expect(fetcherCalls).toBe(0);
  });

  test("start() reads cookie, invokes fetcher on each tick, emits `update`", async () => {
    writeFileSync(cookiePath, "abc123");
    const timers = makeFakeTimers();
    const seenCookies: string[] = [];
    const poller = new PlanUsagePoller({
      fetcher: async (cookie: string) => {
        seenCookies.push(cookie);
        return sampleSnapshot;
      },
      intervalMs: 42_000,
      cookiePath,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });

    const updates: PlanUsageSnapshot[] = [];
    poller.on("update", (snapshot: PlanUsageSnapshot) => updates.push(snapshot));

    poller.start();
    // wait for the initial async run inside start()
    await new Promise((r) => setTimeout(r, 0));

    // setInterval should have been scheduled with the configured interval
    expect(timers.callCount()).toBe(1);
    expect(timers.intervalMs()).toBe(42_000);
    // The initial immediate poll fires during start()
    expect(seenCookies).toEqual(["abc123"]);
    expect(updates.length).toBe(1);
    expect(updates[0]?.metrics.length).toBe(5);

    // Driving the interval produces another fetch
    await timers.tick();
    expect(seenCookies).toEqual(["abc123", "abc123"]);
    expect(updates.length).toBe(2);
  });

  test("fetcher returning `{error}` emits `error` and keeps polling", async () => {
    writeFileSync(cookiePath, "abc");
    const timers = makeFakeTimers();
    let call = 0;
    const poller = new PlanUsagePoller({
      fetcher: async () => {
        call += 1;
        return call === 1 ? { error: "first failed" } : sampleSnapshot;
      },
      intervalMs: 1000,
      cookiePath,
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
    writeFileSync(cookiePath, "abc");
    const timers = makeFakeTimers();
    const poller = new PlanUsagePoller({
      fetcher: async () => {
        throw new Error("network down");
      },
      intervalMs: 1000,
      cookiePath,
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
    writeFileSync(cookiePath, "abc");
    const timers = makeFakeTimers();
    const poller = new PlanUsagePoller({
      fetcher: async () => sampleSnapshot,
      intervalMs: 1000,
      cookiePath,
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
      cookiePath,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });
    expect(() => poller.stop()).not.toThrow();
  });

  test("start() ignores a second call while already running", async () => {
    writeFileSync(cookiePath, "abc");
    const timers = makeFakeTimers();
    const poller = new PlanUsagePoller({
      fetcher: async () => sampleSnapshot,
      intervalMs: 1000,
      cookiePath,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });
    poller.start();
    poller.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(timers.callCount()).toBe(1);
  });

  test("empty cookie file is treated as missing", async () => {
    writeFileSync(cookiePath, "   \n");
    const timers = makeFakeTimers();
    const poller = new PlanUsagePoller({
      fetcher: async () => sampleSnapshot,
      intervalMs: 1000,
      cookiePath,
      clock: () => 111,
      setIntervalImpl: timers.setIntervalImpl,
      clearIntervalImpl: timers.clearIntervalImpl,
    });
    const errors: string[] = [];
    poller.on("error", (r: string) => errors.push(r));
    poller.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/cookie/i);
    expect(timers.callCount()).toBe(0);
  });
});
