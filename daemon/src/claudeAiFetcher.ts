/**
 * Fetches Claude Max plan-usage from Anthropic's OAuth usage endpoint.
 *
 * Auth: reads the OAuth access token Claude Code stores in the macOS
 * Keychain under service `Claude Code-credentials` (JSON blob keyed
 * `claudeAiOauth.accessToken`). Users don't paste anything — the token
 * is already there as soon as they `claude login`.
 *
 * Endpoint + response-shape handling (defensive field-name variants,
 * 401/403/429/timeout policy) adapted from puritysb/AgentDeck
 * (`bridge/src/usage-api.ts`, MIT, © 2025 SerendipityBound). See
 * NOTICE.md.
 */

import type { PlanMetric, PlanUsageSnapshot } from "./types";

export type HttpFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface ProcResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CredentialsReader = () => Promise<ProcResult>;

export type PlanFetcher = (_unused?: string) => Promise<PlanUsageSnapshot | { error: string }>;

export interface ClaudeAiFetcherOptions {
  url?: string;
  httpFetch?: HttpFetch;
  /** Injection: spawns `security find-generic-password ...` in production. */
  readCredentials?: CredentialsReader;
  /** Injection: `Date.now` in production. */
  clock?: () => number;
  /** Request timeout ms; default 10_000. */
  timeoutMs?: number;
}

const DEFAULT_URL = "https://api.anthropic.com/api/oauth/usage";
const OAUTH_BETA_HEADER = "oauth-2025-04-20";
const KEYCHAIN_SERVICE = "Claude Code-credentials";

const defaultReadCredentials: CredentialsReader = async () => {
  const proc = Bun.spawn(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
};

export function makeClaudeAiFetcher(opts: ClaudeAiFetcherOptions = {}): PlanFetcher {
  const url = opts.url ?? DEFAULT_URL;
  const httpFetch: HttpFetch = opts.httpFetch ?? ((u, init) => fetch(u, init));
  const readCredentials = opts.readCredentials ?? defaultReadCredentials;
  const clock = opts.clock ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  return async () => {
    const creds = await loadAccessToken(readCredentials);
    if ("error" in creds) return creds;

    let res: Response;
    try {
      res = await httpFetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "anthropic-beta": OAUTH_BETA_HEADER,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `fetch failed: ${msg}` };
    }

    if (res.status === 401 || res.status === 403) {
      return { error: "access token expired or invalid" };
    }
    if (!res.ok) {
      return { error: `HTTP ${res.status}` };
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { error: "usage endpoint returned non-JSON" };
    }

    logResponseShape(body);
    return parsePlanUsageResponse(body, clock());
  };
}

// One-time log of the response's top-level keys so we discover any new
// buckets Anthropic adds (e.g. the recent "Claude Design" weekly limit
// the user spotted) without changing code first. Logs only when the
// shape differs from what we've seen — keeps the daemon log clean once
// the shape is stable.
let lastLoggedKeys: string | null = null;
function logResponseShape(body: unknown): void {
  if (!body || typeof body !== "object") return;
  const keys = Object.keys(body as Record<string, unknown>).sort();
  const fingerprint = keys.join(",");
  if (fingerprint === lastLoggedKeys) return;
  lastLoggedKeys = fingerprint;
  console.log(`plan response shape: keys=[${fingerprint}]`);
}

export async function loadAccessToken(
  readCredentials: CredentialsReader,
): Promise<{ accessToken: string; expiresAt: number | null } | { error: string }> {
  let result: ProcResult;
  try {
    result = await readCredentials();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { error: `keychain read failed: ${msg}` };
  }
  if (result.exitCode !== 0) {
    return {
      error: "no Claude Code credentials in Keychain — run `claude login` first",
    };
  }
  const raw = result.stdout.trim();
  if (!raw) return { error: "keychain entry empty" };

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { error: "keychain entry is not JSON" };
  }

  const oauth = (parsed.claudeAiOauth ?? parsed.oauth ?? {}) as Record<string, unknown>;
  const accessToken =
    typeof oauth.accessToken === "string"
      ? oauth.accessToken
      : typeof oauth.access_token === "string"
        ? oauth.access_token
        : undefined;
  if (!accessToken) return { error: "credentials missing accessToken" };

  const expiresAt =
    typeof oauth.expiresAt === "number"
      ? oauth.expiresAt
      : typeof oauth.expires_at === "number"
        ? oauth.expires_at
        : null;

  return { accessToken, expiresAt };
}

/**
 * Walk the usage endpoint's response JSON and extract the three metrics
 * we surface (fiveHour, sevenDay, extraUsage). Defensive against field
 * renames — matches the shape AgentDeck handles upstream.
 */
export function parsePlanUsageResponse(body: unknown, fetchedAt: number): PlanUsageSnapshot {
  const b = (body ?? {}) as Record<string, unknown>;
  const metrics: PlanMetric[] = [];

  const five = pluckBucket(b.five_hour ?? b.fiveHour);
  if (five) {
    metrics.push({
      key: "fiveHour",
      label: "5h session",
      percentUsed: five.percentUsed,
      resetAt: five.resetAt,
      detail: five.detail,
    });
  }

  const seven = pluckBucket(b.seven_day ?? b.sevenDay);
  if (seven) {
    metrics.push({
      key: "sevenDay",
      label: "7d all models",
      percentUsed: seven.percentUsed,
      resetAt: seven.resetAt,
      detail: seven.detail,
    });
  }

  const extra = (b.extra_usage ?? b.extraUsage ?? null) as Record<string, unknown> | null;
  if (extra && typeof extra === "object") {
    const enabled = Boolean(extra.is_enabled ?? extra.enabled);
    const used = typeof extra.used_credits === "number" ? extra.used_credits : 0;
    const limit =
      typeof extra.monthly_limit === "number"
        ? extra.monthly_limit
        : typeof extra.monthlyLimit === "number"
          ? (extra.monthlyLimit as number)
          : 0;
    const pct = pickPercent(extra.utilization) ?? (limit > 0 ? (used / limit) * 100 : 0);
    metrics.push({
      key: "extraUsage",
      label: "extra credits",
      percentUsed: pct,
      resetAt: null,
      detail: enabled ? `$${used.toFixed(0)}/$${limit}` : "off",
    });
  }

  return { metrics, fetchedAt };
}

function pickPercent(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    const candidate =
      v.percentage ??
      v.percent ??
      v.usage ??
      v.utilization ??
      v.used_percentage ??
      v.usedPercentage;
    if (typeof candidate === "number") return candidate;
  }
  return undefined;
}

function pluckBucket(
  raw: unknown,
): { percentUsed: number; resetAt: number | null; detail?: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const pct = pickPercent(r.utilization) ?? pickPercent(r.percentage) ?? pickPercent(r.percent);
  if (pct === undefined) return null;
  const resetIso =
    (typeof r.resets_at === "string" && r.resets_at) ||
    (typeof r.resetsAt === "string" && r.resetsAt) ||
    (typeof r.reset_at === "string" && r.reset_at) ||
    (typeof r.expires_at === "string" && r.expires_at) ||
    null;
  const resetAt = resetIso ? Date.parse(resetIso) : null;
  return {
    percentUsed: pct,
    resetAt: resetAt !== null && Number.isNaN(resetAt) ? null : resetAt,
    detail: resetIso ? `resets ${shortTime(resetIso)}` : undefined,
  };
}

function shortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Legacy default export — lets older call sites still just `fetcher()`. */
export const claudeAiFetcher: PlanFetcher = async () => {
  const fetcher = makeClaudeAiFetcher();
  return fetcher();
};
