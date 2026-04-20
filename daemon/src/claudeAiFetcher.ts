import type { PlanMetric, PlanMetricKey, PlanUsageSnapshot } from "./types";

/**
 * Matches the shape of `(cookie: string) => Promise<PlanUsageSnapshot | { error }>`
 * expected by PlanUsagePoller.
 */
export type PlanFetcher = (cookie: string) => Promise<PlanUsageSnapshot | { error: string }>;

export type HttpFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<Response>;

export interface ClaudeAiFetcherOptions {
  /** Placeholder URL — swapped for the real endpoint in Phase 5.2. */
  url?: string;
  /** Injection point: in production, the global `fetch`. */
  httpFetch?: HttpFetch;
  /** Injection point: `Date.now` in production. */
  clock?: () => number;
}

/**
 * Default placeholder URL. The real endpoint adapter is Phase 5.2 follow-up
 * once Nick identifies the exact URL shape. Until then, `parsePlanUsageResponse`
 * works off a fixture-compatible schema (see test file) so the plugin wire-up
 * can be exercised end-to-end with a mock.
 */
const DEFAULT_URL = "https://claude.ai/api/organizations";

export function createClaudeAiFetcher(opts: ClaudeAiFetcherOptions = {}): PlanFetcher {
  const url = opts.url ?? DEFAULT_URL;
  const httpFetch: HttpFetch = opts.httpFetch ?? ((u, init) => fetch(u, init));
  const clock = opts.clock ?? (() => Date.now());

  return async (cookie: string) => {
    if (!cookie || cookie.trim().length === 0) {
      return { error: "cookie is empty; run `claudedeck cookie-set` to configure" };
    }
    let res: Response;
    try {
      res = await httpFetch(url, {
        method: "GET",
        headers: {
          Cookie: cookie,
          Accept: "application/json",
          // Light UA so requests aren't completely fingerprint-blank. Real
          // endpoint may want more — Phase 5.2.
          "User-Agent": "claudedeck-daemon/0.1",
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `fetch failed: ${msg}` };
    }
    if (!res.ok) {
      return { error: `HTTP ${res.status} ${res.statusText}` };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `invalid JSON body: ${msg}` };
    }
    return parsePlanUsageResponse(body, clock());
  };
}

interface RawUsageSlot {
  percent_used?: unknown;
  reset_at_ms?: unknown;
  detail?: unknown;
}

/**
 * Pure JSON → snapshot adapter. Kept in this module (not the poller) so the
 * endpoint-specific mapping can be swapped in Phase 5.2 without touching the
 * poller logic.
 *
 * The canonical shape we look for right now:
 * ```
 * { usage: {
 *     session_5h: { percent_used, reset_at_ms, detail? },
 *     weekly_all: {...},
 *     weekly_sonnet: {...},
 *     weekly_design: {...},
 *     daily_routines: {...},
 * } }
 * ```
 * Real shape TBD in Phase 5.2.
 */
export function parsePlanUsageResponse(
  json: unknown,
  fetchedAt: number,
): PlanUsageSnapshot | { error: string } {
  if (!json || typeof json !== "object") {
    return { error: "response is not an object" };
  }
  const usage = (json as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") {
    return { error: "response missing `usage` object" };
  }
  const u = usage as Record<string, RawUsageSlot | undefined>;

  const slots: Array<{
    key: PlanMetricKey;
    label: string;
    raw: RawUsageSlot | undefined;
  }> = [
    { key: "session5h", label: "5h session", raw: u.session_5h },
    { key: "weeklyAll", label: "Weekly all", raw: u.weekly_all },
    { key: "weeklySonnet", label: "Weekly Sonnet", raw: u.weekly_sonnet },
    { key: "weeklyDesign", label: "Weekly Design", raw: u.weekly_design },
    { key: "dailyRoutines", label: "Daily routines", raw: u.daily_routines },
  ];

  const metrics: PlanMetric[] = slots.map(({ key, label, raw }) => {
    const percent = clampPercent(raw?.percent_used);
    const resetAt = toNumberOrNull(raw?.reset_at_ms);
    const detail = typeof raw?.detail === "string" ? raw.detail : undefined;
    return detail
      ? { key, label, percentUsed: percent, resetAt, detail }
      : { key, label, percentUsed: percent, resetAt };
  });

  return { metrics, fetchedAt };
}

function clampPercent(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  if (v < 0) return 0;
  if (v > 100) return 100;
  return v;
}

function toNumberOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return null;
}
