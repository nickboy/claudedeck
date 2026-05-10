import type { PlanMetric, PlanMetricKey } from "../../../daemon/src/types";

export interface PlanUsageRender {
  title: string;
  highlight: boolean;
  warn: boolean; // 50% ≤ p < 80%
  alert: boolean; // p ≥ 80% OR lastError present
}

/**
 * Pure render fn. Consumes the most recent `PlanUsageSnapshot.metrics`
 * plus the UI's currently-selected mode (which key of PlanMetricKey the
 * user is cycled to), and the last error (if any). Returns title string
 * + flags the SDK adapter uses to drive `setTitle` / `showAlert`.
 */
export function renderPlanUsage(
  metrics: PlanMetric[],
  currentMode: PlanMetricKey,
  lastError: string | undefined,
): PlanUsageRender {
  if (metrics.length === 0) {
    if (lastError) {
      // 18 chars of error text fits roughly two lines on the MK.2 key
      // and conveys enough of common reasons (e.g. "access token expired",
      // "fetch failed: …", "no Claude Code credentials") for the user
      // to know what action to take. Earlier 12-char limit clipped to
      // useless prefixes like "access tok…".
      return {
        title: `plan\nerror: ${truncate(lastError, 18)}`,
        highlight: false,
        warn: false,
        alert: true,
      };
    }
    return { title: "plan\nUSE", highlight: false, warn: false, alert: false };
  }

  const metric = metrics.find((m) => m.key === currentMode) ?? metrics[0];
  if (!metric) return { title: "plan\nUSE", highlight: false, warn: false, alert: false };

  const pct = Math.max(0, Math.round(metric.percentUsed));
  const detailLine = metric.detail ? `\n${truncate(metric.detail, 10)}` : "";
  const title = `${metric.label}\n${pct}%${detailLine}`;

  return {
    title,
    highlight: pct < 50,
    warn: pct >= 50 && pct < 80,
    alert: pct >= 80,
  };
}

/**
 * Move to the next metric key. Wraps at the end; unknown current falls
 * back to the first. Empty list is a no-op (returns input).
 */
export function cyclePlanMode(
  keys: readonly PlanMetricKey[],
  current: PlanMetricKey,
): PlanMetricKey {
  if (keys.length === 0) return current;
  const idx = keys.indexOf(current);
  if (idx < 0) return keys[0] as PlanMetricKey;
  return keys[(idx + 1) % keys.length] as PlanMetricKey;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, Math.max(1, n - 1))}…`;
}
