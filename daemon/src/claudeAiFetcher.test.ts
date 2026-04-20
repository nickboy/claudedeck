import { describe, expect, test } from "bun:test";
import { createClaudeAiFetcher, parsePlanUsageResponse } from "./claudeAiFetcher";
import type { PlanUsageSnapshot } from "./types";

describe("createClaudeAiFetcher", () => {
  test("returns error without httpFetch call when cookie is empty", async () => {
    let called = 0;
    const fetcher = createClaudeAiFetcher({
      httpFetch: async () => {
        called += 1;
        return new Response("nope", { status: 200 });
      },
      clock: () => 1,
    });
    const result = await fetcher("");
    expect(called).toBe(0);
    expect("error" in result && result.error).toMatch(/cookie/i);
  });

  test("returns error on non-2xx HTTP response", async () => {
    const fetcher = createClaudeAiFetcher({
      httpFetch: async () => new Response("forbidden", { status: 403 }),
      clock: () => 1,
    });
    const result = await fetcher("abc");
    expect("error" in result && result.error).toMatch(/403/);
  });

  test("returns error when httpFetch throws (transport-level failure)", async () => {
    const fetcher = createClaudeAiFetcher({
      httpFetch: async () => {
        throw new Error("ECONNREFUSED");
      },
      clock: () => 1,
    });
    const result = await fetcher("abc");
    expect("error" in result && result.error).toMatch(/ECONNREFUSED/);
  });

  test("on 2xx, parses body into a PlanUsageSnapshot with all 5 metrics", async () => {
    const body = fixturePlanUsageJson();
    const fetcher = createClaudeAiFetcher({
      httpFetch: async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      clock: () => 999,
    });
    const result = (await fetcher("cookie-value")) as PlanUsageSnapshot;
    expect("error" in result).toBe(false);
    expect(result.metrics.length).toBe(5);
    const keys = [...result.metrics.map((m) => m.key)].sort();
    const expected: readonly string[] = [
      "dailyRoutines",
      "session5h",
      "weeklyAll",
      "weeklyDesign",
      "weeklySonnet",
    ].sort();
    expect(keys).toEqual(expected as typeof keys);
    expect(result.fetchedAt).toBe(999);
  });

  test("sends the cookie in the Cookie header", async () => {
    let observedHeader = "";
    const fetcher = createClaudeAiFetcher({
      httpFetch: async (_url, init) => {
        const headers = new Headers(init?.headers);
        observedHeader = headers.get("Cookie") ?? "";
        return new Response(JSON.stringify(fixturePlanUsageJson()), { status: 200 });
      },
      clock: () => 1,
    });
    await fetcher("sessionKey=XYZ");
    expect(observedHeader).toContain("sessionKey=XYZ");
  });
});

describe("parsePlanUsageResponse", () => {
  test("extracts a 5-metric snapshot from a known-shape JSON fixture", () => {
    const result = parsePlanUsageResponse(fixturePlanUsageJson(), 555);
    if ("error" in result) throw new Error(`expected snapshot, got error: ${result.error}`);
    expect(result.metrics.length).toBe(5);
    const session5h = result.metrics.find((m) => m.key === "session5h");
    expect(session5h?.percentUsed).toBe(25);
    expect(session5h?.resetAt).toBe(1_900_000_000_000);
    expect(result.fetchedAt).toBe(555);
  });

  test("returns error for unrecognised / empty JSON", () => {
    const result = parsePlanUsageResponse({}, 0);
    expect("error" in result).toBe(true);
  });

  test("returns error when JSON is not an object", () => {
    expect("error" in parsePlanUsageResponse(null, 0)).toBe(true);
    expect("error" in parsePlanUsageResponse("nope", 0)).toBe(true);
    expect("error" in parsePlanUsageResponse(42, 0)).toBe(true);
  });

  test("tolerates missing optional fields (defaults to 0%, resetAt=null)", () => {
    const result = parsePlanUsageResponse({ usage: { session_5h: {} } }, 77);
    if ("error" in result) throw new Error(`expected snapshot, got error: ${result.error}`);
    const m = result.metrics.find((x) => x.key === "session5h");
    expect(m?.percentUsed).toBe(0);
    expect(m?.resetAt).toBeNull();
  });

  test("clamps out-of-range percentages to 0–100", () => {
    const result = parsePlanUsageResponse(
      {
        usage: {
          session_5h: { percent_used: 250 },
          weekly_all: { percent_used: -10 },
        },
      },
      0,
    );
    if ("error" in result) throw new Error("unexpected error");
    const s = result.metrics.find((m) => m.key === "session5h");
    const w = result.metrics.find((m) => m.key === "weeklyAll");
    expect(s?.percentUsed).toBe(100);
    expect(w?.percentUsed).toBe(0);
  });
});

/**
 * Fixture shaped after the placeholder adapter in claudeAiFetcher.ts. When
 * the real claude.ai endpoint is identified (Phase 5.2), update this fixture
 * AND the fetcher in lockstep.
 */
function fixturePlanUsageJson(): unknown {
  return {
    usage: {
      session_5h: { percent_used: 25, reset_at_ms: 1_900_000_000_000 },
      weekly_all: { percent_used: 40, reset_at_ms: 2_000_000_000_000 },
      weekly_sonnet: { percent_used: 15, reset_at_ms: 2_000_000_000_000 },
      weekly_design: { percent_used: 5, reset_at_ms: 2_000_000_000_000 },
      daily_routines: { percent_used: 60, reset_at_ms: 1_800_000_000_000 },
    },
  };
}
