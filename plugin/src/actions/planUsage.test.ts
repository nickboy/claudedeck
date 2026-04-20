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
    expect(renderPlanUsage([], "session5h", undefined)).toEqual({
      title: "plan\nUSE",
      highlight: false,
      warn: false,
      alert: false,
    });
  });

  test("shows error detail when lastError is present", () => {
    const out = renderPlanUsage([], "session5h", "401 expired");
    expect(out.title).toContain("error");
    expect(out.title.toLowerCase()).toContain("401");
    expect(out.alert).toBe(true);
  });
});

describe("renderPlanUsage — metric thresholds", () => {
  const five = makeMetric("session5h", 14, "5h session", "46m left");

  test("shows label, percent, detail at green", () => {
    const out = renderPlanUsage([five], "session5h", undefined);
    expect(out.title).toContain("5h session");
    expect(out.title).toContain("14%");
    expect(out.title).toContain("46m");
    expect(out.warn).toBe(false);
    expect(out.alert).toBe(false);
  });

  test("warn=true at 50% ≤ percent < 80%", () => {
    const out = renderPlanUsage([makeMetric("session5h", 60)], "session5h", undefined);
    expect(out.warn).toBe(true);
    expect(out.alert).toBe(false);
  });

  test("alert=true at percent ≥ 80%", () => {
    const out = renderPlanUsage([makeMetric("session5h", 80)], "session5h", undefined);
    expect(out.alert).toBe(true);
  });

  test("alert=true at percent ≥ 100% (overflow)", () => {
    const out = renderPlanUsage([makeMetric("session5h", 150)], "session5h", undefined);
    expect(out.alert).toBe(true);
  });
});

describe("renderPlanUsage — mode selection", () => {
  const metrics: PlanMetric[] = [
    makeMetric("session5h", 10, "5h"),
    makeMetric("weeklyAll", 40, "Weekly"),
    makeMetric("weeklySonnet", 70, "Sonnet"),
  ];

  test("selects the metric matching currentMode", () => {
    expect(renderPlanUsage(metrics, "weeklyAll", undefined).title).toContain("Weekly");
    expect(renderPlanUsage(metrics, "weeklySonnet", undefined).title).toContain("Sonnet");
  });

  test("falls back to the first metric when currentMode is not present", () => {
    const out = renderPlanUsage(metrics, "dailyRoutines", undefined);
    expect(out.title).toContain("5h");
  });
});

describe("cyclePlanMode", () => {
  const keys: PlanMetricKey[] = ["session5h", "weeklyAll", "weeklySonnet"];

  test("cycles forward through the given metric keys", () => {
    expect(cyclePlanMode(keys, "session5h")).toBe("weeklyAll");
    expect(cyclePlanMode(keys, "weeklyAll")).toBe("weeklySonnet");
  });

  test("wraps at the end", () => {
    expect(cyclePlanMode(keys, "weeklySonnet")).toBe("session5h");
  });

  test("unknown current falls back to first", () => {
    expect(cyclePlanMode(keys, "dailyRoutines")).toBe("session5h");
  });

  test("empty list returns the same key", () => {
    expect(cyclePlanMode([], "session5h")).toBe("session5h");
  });
});
