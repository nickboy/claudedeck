# Phase 5 — Plan Usage Poller (daemon-side)

**Goal:** Surface Claude Max plan usage (5h session, weekly all,
weekly Sonnet, weekly Design, daily routines) on the daemon's
WebSocket so the Stream Deck plugin can render live progress bars.

This doc covers the **daemon-side** scope only. The plugin render
layer is a separate Phase 5 sub-task.

---

## Status

Branch: `feat/phase-5-plan-usage-poller`

- Types + poller + fetcher stub + config — done.
- Bootstrap wiring + `server.broadcast` exposure — done.
- CLI `cookie-set` + `doctor` `cookie-configured` check — done.
- Plan doc (this file) — done.
- Plugin render layer — deferred (separate task).
- Real claude.ai endpoint adapter — deferred, Phase 5.2.
- Retry / backoff on the poller — deferred, Phase 5.3.

---

## Architecture

```
              ~/.claudedeck/cookie  (chmod 600, written by
                     │             `claudedeck cookie-set`)
                     ▼
             ┌───────────────────┐
             │ PlanUsagePoller   │  EventEmitter
             │  start()/stop()   │
             │  every N seconds  │
             └────────┬──────────┘
                      │ update / error
                      ▼
             ┌───────────────────┐
             │ wirePlanPoller…   │  bootstrap helper
             └────────┬──────────┘
                      │
                      ▼
             ┌───────────────────┐
             │ server.broadcast  │  → plan:update / plan:error
             └────────┬──────────┘
                      │
                      ▼
             ┌───────────────────┐
             │ WS subscribers    │  (plugin, `test-roundtrip`, …)
             └───────────────────┘
```

## Injection seams (preserves testability)

| Seam | Where | Why |
| --- | --- | --- |
| `fetcher` | `PlanUsagePoller` constructor | Tests supply a canned snapshot; no network in unit tests. |
| `setIntervalImpl` / `clearIntervalImpl` | `PlanUsagePoller` constructor | Fake timers so tests drive ticks synchronously. |
| `httpFetch` | `createClaudeAiFetcher` | Mock HTTP responses in `claudeAiFetcher.test.ts`. |
| `clock` | both modules | Deterministic `fetchedAt` stamps. |
| `cookiePath` | both `PlanUsagePoller` and `CliOptions` | Tests use a tmp path; production uses `~/.claudedeck/cookie`. |
| `readLine` | `runCookieSet` | Tests pass a canned string; production reads one line from stdin. |
| `opts.plan.enable` | `bootstrap` | Disable the poller in tests (no cookie, no network). |

## Cookie lifecycle

1. User opens claude.ai in a browser, logs in, copies the
   `sessionKey` cookie value (DevTools → Application → Cookies).
2. `claudedeck cookie-set` → writes the value to
   `~/.claudedeck/cookie`, chmod 0600.
3. Next daemon start reads the cookie path once (on poller start);
   if missing/empty → emits `plan:error` and does NOT schedule the
   loop.
4. Each poll attempt sends the cookie in the `Cookie` header. A
   non-2xx or fetch error is emitted as `plan:error`.
5. When the cookie eventually expires (claude.ai's TTL), users
   re-run `claudedeck cookie-set` and restart the daemon.

Keychain-backed storage is in `docs/deferred.md` §6.

## Error policy

Emit-and-wait-next-tick. Any single failing poll surfaces as
`plan:error` on the WS. The poller continues ticking at its
configured interval; no retry / no backoff in Phase 5. Phase 5.3
(see `docs/deferred.md` §7 once added) would layer exponential
backoff with jitter.

## Data shape

```ts
export type PlanMetricKey =
  | "session5h"
  | "weeklyAll"
  | "weeklySonnet"
  | "weeklyDesign"
  | "dailyRoutines";

export interface PlanMetric {
  key: PlanMetricKey;
  label: string;
  percentUsed: number;    // 0–100
  resetAt: number | null; // unix ms or null
  detail?: string;
}

export interface PlanUsageSnapshot {
  metrics: PlanMetric[];
  fetchedAt: number;
}
```

Five keys are sent every poll. Missing slots degrade gracefully
to `percentUsed: 0, resetAt: null`.

## Config

```toml
[plan]
enabled = true             # set false to disable the poller entirely
poll_interval_ms = 60000   # 60s default
cookie_path = "~/.claudedeck/cookie"
```

Config validation mirrors the rest of `daemon/src/config.ts`;
invalid types throw at load time with the file path in the error.

## Deferred endpoint adapter (Phase 5.2)

`claudeAiFetcher.ts` currently targets a placeholder URL
(`https://claude.ai/api/organizations`) and parses a placeholder
shape:

```json
{
  "usage": {
    "session_5h": { "percent_used": 25, "reset_at_ms": 1900000000000 },
    "weekly_all": { "percent_used": 40, "reset_at_ms": ... },
    ...
  }
}
```

This shape is **not** verified against the real claude.ai response.
The `parsePlanUsageResponse` function was split out specifically so
that when Nick captures the real URL + JSON, only that pure adapter
and its fixture need to change — the poller, broadcast wiring, and
WS contract stay stable.

## Test matrix

| File | Tests | Coverage |
| --- | --- | --- |
| `daemon/src/planUsagePoller.test.ts` | 8 | missing cookie, happy path, fetcher error, fetcher throws, stop(), stop-before-start, double-start, empty-cookie-file |
| `daemon/src/claudeAiFetcher.test.ts` | 10 | empty cookie short-circuits, non-2xx, transport throw, happy parse, cookie header propagation, parse fixture, parse rejects bad input, parse tolerates missing fields, parse clamps out-of-range |
| `daemon/src/bootstrap.test.ts` | 7 | pre-existing + plan-disabled no-poller + plan-enabled WS receives `plan:update` + plan-error WS receives `plan:error` |
| `daemon/src/config.test.ts` | 14 | pre-existing + plan defaults + plan custom values + rejects bad types |
| `cli/src/cookieSet.test.ts` | 6 | prompts, mode 0600, parent dirs, empty input, idempotency, stdin error, byte count |
| `cli/src/doctor.test.ts` | 22 | pre-existing + cookie green/missing/wrong-mode + runDoctor aggregates cookie result |
| `cli/src/claudedeck.test.ts` | 12 | pre-existing + cookie-set dispatch + idempotent + default path |
