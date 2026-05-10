import { describe, expect, test } from "bun:test";
import type { PlanMetric, PlanMetricKey } from "../../../daemon/src/types";
import { cyclePlanMode, renderPlanUsage } from "./planUsage";

const makeMetric = (
  key: PlanMetricKey,
  percentUsed: number,
  label: string = key,
  detail?: string,
): PlanMetric => ({ key, label, percentUsed, resetAt: null, detail });

describe("renderPlanUsage — empty states", () => {
  test("returns placeholder title when no metrics are known", () => {
    expect(renderPlanUsage([], "fiveHour", undefined)).toEqual({
      title: "plan\nUSE",
      highlight: false,
      warn: false,
      alert: false,
    });
  });

  test("shows error detail when lastError is present", () => {
    const out = renderPlanUsage([], "fiveHour", "401 expired");
    expect(out.title).toContain("error");
    expect(out.title.toLowerCase()).toContain("401");
    expect(out.alert).toBe(true);
  });

  test("truncates a long error message to 18 chars (no longer 12)", () => {
    // Earlier the limit was 12 which clipped most useful prefixes like
    // "access token expired" → "access toke…". 18 keeps enough context
    // to identify the cause. truncate(n) does slice(0, n-1) + "…",
    // so n=18 yields 17 leading chars + ellipsis.
    const reason = "access token expired or invalid";
    const out = renderPlanUsage([], "fiveHour", reason);
    expect(out.title).toContain("error: access token expi…");
    expect(out.title).not.toContain("error: access toke…"); // 12-char form
  });
});

describe("renderPlanUsage — metric thresholds", () => {
  const five = makeMetric("fiveHour", 14, "5h session", "46m left");

  test("shows label, percent, detail at green", () => {
    const out = renderPlanUsage([five], "fiveHour", undefined);
    expect(out.title).toContain("5h session");
    expect(out.title).toContain("14%");
    expect(out.title).toContain("46m");
    expect(out.warn).toBe(false);
    expect(out.alert).toBe(false);
  });

  test("warn=true at 50% ≤ percent < 80%", () => {
    const out = renderPlanUsage([makeMetric("fiveHour", 60)], "fiveHour", undefined);
    expect(out.warn).toBe(true);
    expect(out.alert).toBe(false);
  });

  test("alert=true at percent ≥ 80%", () => {
    const out = renderPlanUsage([makeMetric("fiveHour", 80)], "fiveHour", undefined);
    expect(out.alert).toBe(true);
  });

  test("alert=true at percent ≥ 100% (overflow)", () => {
    const out = renderPlanUsage([makeMetric("fiveHour", 150)], "fiveHour", undefined);
    expect(out.alert).toBe(true);
  });
});

describe("renderPlanUsage — mode selection", () => {
  const metrics: PlanMetric[] = [
    makeMetric("fiveHour", 10, "5h"),
    makeMetric("sevenDay", 40, "Weekly"),
    makeMetric("extraUsage", 70, "Sonnet"),
  ];

  test("selects the metric matching currentMode", () => {
    expect(renderPlanUsage(metrics, "sevenDay", undefined).title).toContain("Weekly");
    expect(renderPlanUsage(metrics, "extraUsage", undefined).title).toContain("Sonnet");
  });

  test("falls back to the first metric when currentMode is not present", () => {
    // Strip extraUsage so our selector misses; should pick "5h" (first).
    const partial = metrics.filter((m) => m.key !== "extraUsage");
    const out = renderPlanUsage(partial, "extraUsage", undefined);
    expect(out.title).toContain("5h");
  });
});

describe("cyclePlanMode", () => {
  const keys: PlanMetricKey[] = ["fiveHour", "sevenDay", "extraUsage"];

  test("cycles forward through the given metric keys", () => {
    expect(cyclePlanMode(keys, "fiveHour")).toBe("sevenDay");
    expect(cyclePlanMode(keys, "sevenDay")).toBe("extraUsage");
  });

  test("wraps at the end", () => {
    expect(cyclePlanMode(keys, "extraUsage")).toBe("fiveHour");
  });

  test("unknown current falls back to first", () => {
    expect(cyclePlanMode(keys, "extraUsage")).toBe("fiveHour");
  });

  test("empty list returns the same key", () => {
    expect(cyclePlanMode([], "fiveHour")).toBe("fiveHour");
  });
});
