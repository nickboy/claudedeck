# Plan Usage 429 — debug prompt for another Claude

Copy the section below verbatim and paste it to another Claude (claude.ai
or another Claude Code instance) to get a targeted patch for the
plan-usage 429 issue.

---

I have a Bun/TypeScript daemon that polls Anthropic's OAuth usage
endpoint to display Claude Max plan-usage on a Stream Deck. The daemon
polls every 60 seconds and uses 2^N exponential backoff on errors
(capped at 10 min). The endpoint has been returning HTTP 429
continuously for ~18 hours (111 consecutive errors, 0 successes ever
in the lifetime of the daemon).

I just probed it manually with curl. Anthropic's response:

```
HTTP/2 429
date: Mon, 11 May 2026 01:55:01 GMT
content-type: application/json
content-length: 107
retry-after: 272
cache-control: private, max-age=0, no-store, no-cache, must-revalidate
cf-ray: 9f9d8f1e6db975ec-SEA
server: cloudflare

{
  "error": {
    "type": "rate_limit_error",
    "message": "Rate limited. Please try again later."
  }
}
```

So there IS a `Retry-After` header, but my poller doesn't read it. My
backoff is decoupled from what Anthropic is actually asking, which
means I'm hitting the endpoint at intervals that don't align with the
rate-limit window, and each unaligned hit may be resetting the window.

**Current request shape** (from `daemon/src/claudeAiFetcher.ts`):

```typescript
fetch("https://api.anthropic.com/api/oauth/usage", {
  method: "GET",
  headers: {
    Authorization: `Bearer ${tokenFromKeychain}`,  // Claude Code's OAuth token
    "anthropic-beta": "oauth-2025-04-20",
    Accept: "application/json",
  },
});
```

The token is read from macOS Keychain entry `Claude Code-credentials` —
the same OAuth token Claude Code itself uses. Token is fresh (the
non-expired path returns 429, not 401, so auth itself is fine).

**Current backoff** (`daemon/src/planUsagePoller.ts`):

```typescript
private static readonly MAX_BACKOFF_MS = 10 * 60_000;  // 10 min cap
const factor = 2 ** Math.min(this.consecutiveErrors, 20);
this.currentIntervalMs = Math.min(this.intervalMs * factor, MAX_BACKOFF_MS);
```

Base `intervalMs` is 60_000 (60s). Progression: 60s → 120s → 240s → 480s
→ 600s (capped) → 600s → 600s ...

The daemon also only polls when at least one Stream Deck plugin is
connected via WebSocket — there's no idle polling. So when this daemon
is running with my Stream Deck app open, it generates ~60 requests/hour
in steady state when not in error, and one request per 600s when
backed off.

**Three questions, in priority order:**

1. **Honoring `Retry-After`**: what's the cleanest TypeScript pattern
   to parse the `Retry-After` header (it can be either an
   integer-seconds value like `272` OR an HTTP-date), and use that
   value to schedule the next poll instead of my fixed-exponential
   schedule? My current code throws away the `Response` object after
   reading `res.status`; I'd need to surface the header back to the
   poller. Code to update lives in:

   - `daemon/src/claudeAiFetcher.ts` at the `if (!res.ok)` branch
     (around line 87) — currently returns a string error; needs to
     also surface `retryAfterMs` for the poller to consume.
   - `daemon/src/planUsagePoller.ts` `updateCadence` method (around
     line 104-118) — currently uses pure exponential; should use
     `retryAfterMs` when present, fall back to exponential when not.

2. **Right cadence for this endpoint**: 60 seconds feels too aggressive
   for an account-level usage endpoint. Plan-usage buckets reset on
   5-hour / 7-day / weekly cadences — polling every minute is ~300×
   more often than the data actually changes. What's a reasonable
   default? Should I go to 5 minutes? 15 minutes? Is there documented
   rate-limit info for `/api/oauth/usage` that I'm missing? (The
   endpoint isn't in Anthropic's public API documentation that I can
   find; it's the same one claude.ai's web UI hits to populate its
   usage panel.)

3. **Alternative approaches**: is there a server-sent events stream or
   WebSocket version of this endpoint that pushes updates instead of
   polling? Or is there a different endpoint specifically intended for
   long-running background monitor use cases? I'd accept a 5-minute
   "stale-by-design" snapshot if it meant I never have to poll
   actively.

**Out of scope (don't suggest these):**

- Fixing my OAuth scope. The token works (we get back 429, not 401).
- Adding a Redis/disk cache layer. The data has to come fresh-ish from
  Anthropic; the polling is the cache.
- Switching products or migrating away from Claude Max.
- Adding circuit-breaker / DLQ patterns; this is a single-user, single-
  machine daemon.

**Constraints:**

- Single-user, single-machine daemon. No HA, no shared rate-limit pool.
- The daemon already only polls when at least one Stream Deck plugin is
  connected via WebSocket.
- I'm OK with the Stream Deck key showing "stale data from N minutes
  ago" for up to ~15 min if it means we stop getting 429-banned.
- Code is TypeScript strict, Bun runtime, monorepo with Bun workspaces.

**What I want from you:**

A concrete patch (diff or full file replacement) to
`daemon/src/claudeAiFetcher.ts` and `daemon/src/planUsagePoller.ts`
that:

1. Honors the `Retry-After` header on 429 (also fine if you generalize
   to all 4xx/5xx that include the header).
2. Sets a more sensible default polling interval — recommend a value
   and explain why.
3. Falls back to current exponential behaviour when no `Retry-After`
   header is present.
4. Includes new tests for the parsing logic (integer-seconds and
   HTTP-date both).

If you discover that `/api/oauth/usage` has documented rate limits or
that there's an alternative consumption-friendly endpoint (e.g.
something that pushes via SSE), point me at the docs and recommend the
migration path.

**Repo** (public): <https://github.com/nickboy/claudedeck>

The two files to touch:

- <https://github.com/nickboy/claudedeck/blob/main/daemon/src/claudeAiFetcher.ts>
- <https://github.com/nickboy/claudedeck/blob/main/daemon/src/planUsagePoller.ts>

The existing tests live next to those files (`*.test.ts`). Run with
`bun test`. Style is enforced by Biome (`bun run lint`).

---

## After-action: when you get a patch back

Run locally:

```bash
git checkout -b fix/plan-usage-honor-retry-after
# apply patch from agent
bun test
bun run typecheck
bun run lint
```

Then verify the live fix by tailing daemon.log while the poller is
running:

```bash
tail -f ~/.claudedeck/daemon.log | grep "plan:"
```

Look for `retry-after=` in the error line (now that the fetcher
captures it — see commit "fix(daemon): include Retry-After + body in
plan-usage error log"). After the patch lands, the next-tick interval
in `plan poller backoff: errors=N nextTickMs=M` should match the
`retry-after` value from the error line.
