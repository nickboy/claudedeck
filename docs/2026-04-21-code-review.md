# 2026-04-21 — ClaudeDeck code review

Full review of daemon, plugin, CLI, and hooks workspaces. Scope: permission-relay correctness, error handling, HTTP hook migration readiness, state management, type safety, security, and test coverage.

> **2026-04-21 addendum — correction.** Executive-summary item 4 and
> the Suspect #1 analysis in the companion bug doc originally cited a
> "5 s cap" on the PreToolUse hold. That was taken from CLAUDE.md
> without verification. The **actual cap in the code is 590 s** —
> see `daemon/src/server.ts:28, :100` and the comment block at
> `:17-27`. CLAUDE.md is stale and should be updated. The race
> condition itself (double-finalise between timeout and
> `permission:respond`) is real but less urgent than framed. See
> `docs/2026-04-21-yes-button-bug.md` for the corrected bug
> investigation and the real top suspects.

---

## Executive summary

1. **Strong core.** Daemon state machine, permission-relay path, and BridgeClient reconnection logic are solid. Tests cover the happy path comprehensively.

2. **Urgent: no uncaughtException / unhandledRejection handlers.** Both daemon (`daemon/src/index.ts`) and plugin (`plugin/src/plugin.ts`) lack top-level error handlers. Research doc Q5 flags this as the likely cause of mystery plugin restarts; adding them is 30 minutes of defensive work.

3. **HTTP hook migration ready.** Code is already prepared: `server.ts` handler architecture, hook dispatch, and permission-response wiring will port cleanly to `type: "http"`. See section 7 for the migration plan.

4. **One critical race condition in permission timeout.** The 5 s / 590 s timeout logic in `server.ts:235–240` clears state on timer fire but does NOT check if the response has already been sent by a concurrent `permission:respond` WS command. If both fire simultaneously, the second finalise() call sees `resolved = true` and returns early, leaving the stream stuck. This is non-fatal (timeout wins), but the comment at line 195 claiming idempotency is misleading.

5. **Plugin state reconciliation incomplete.** On WS reconnect, the daemon replays pending permissions (server.ts:129–143), but the plugin's `permissionBySession` map is not repopulated if the reconnect happens *mid-stream* of a tool call. The plugin sees the WS event but if it was dropped during disconnect, the Map never knows and concurrent tool calls can collide.

---

## Critical findings

### 1. Missing uncaughtException / unhandledRejection handlers (daemon + plugin)

**File:** `daemon/src/index.ts` (lines 10–32)  
**File:** `plugin/src/plugin.ts` (lines 1–25)

**Issue:** Both processes exit on uncaught exceptions. The Stream Deck SDK watchdog detects process death and respawns the plugin; the daemon's launchd agent does the same. These restarts are silent, making it hard to diagnose what went wrong.

**Impact:** High. Intermittent errors in async event handlers (e.g., JSON.parse failures in WS message handlers, failed state-store updates) crash the process and trigger silent restarts observed as "plugin disconnects randomly."

**Fix:**
- Daemon (index.ts after line 25): Add
  ```typescript
  process.on('uncaughtException', (err: unknown) => {
    console.error('uncaughtException:', err);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason: unknown) => {
    console.error('unhandledRejection:', reason);
  });
  ```
- Plugin (plugin.ts after line 24, before imports): Add the same handlers, but log to `~/.claudedeck/plugin.log` via the existing `plog()` function.

**Effort:** ~30 min including testing.

---

### 2. Permission-timeout race condition (daemon)

**File:** `daemon/src/server.ts:213–248` (function `handlePreToolUse`)

**Issue:** Two concurrent flows can finalise the same response:
1. User presses YES → `handleCommand` → `permission:respond` WS command → `finalise()` with allow.
2. Timeout fires simultaneously → `finalise()` with `{ received: true }`.

The `if (resolved) return` guard at line 217 prevents double-send, but the semantics are: "whichever finalise() runs first wins, the other is silently dropped." This is non-fatal (the timeout always loses to a key press), but the comment at line 195 ("idempotent") is misleading. If a developer refactors this, they might assume both can be sent.

**Impact:** Low. Fire-and-forget semantics work as intended in practice, but the code invites misunderstanding.

**Fix:** Clarify the comment at line 195: "No-op if already resolved (timeout or prior key press)." Or better, unify the two paths: on a late key press (after timeout fired), the WS handler should check `resolved` and no-op gracefully.

**Effort:** ~15 min (comment + optional refactor).

---

### 3. Plugin WS reconnect missing pending-permission state restore (plugin)

**File:** `plugin/src/plugin.ts:89–143` (especially the reconnect flow)

**Issue:** When the BridgeClient reconnects after a WS close (e.g., daemon restart or network hiccup), the daemon replays pending-permission events (server.ts:129–143). The plugin's `permissionBySession` Map is then populated via the `permission:pending` event handler at line 303.

However, if the plugin received a `permission:pending` event, then WS disconnected *before* the plugin could process and store it in `permissionBySession`, the event is lost. On reconnect, the daemon's replay sends the same event again. But if the event handler is async (which it is — see line 327 with `await repaintPermissions()`), and the WS closes before the handler completes, we lose the Map entry.

**Practical impact:** Low in v1 (fire-and-forget semantics; missing pending is non-fatal). High in Phase 4+ (when blocking semantics kick in and we truly need the plugin to be the gatekeeper).

**Attack scenario:**
1. Claude fires PreToolUse for session S1 → daemon broadcasts `permission:pending` to WS.
2. Plugin receives event, starts async processing, hits first `await` at line 327.
3. WS disconnects (daemon restart).
4. Plugin's handler resumes, stores in `permissionBySession`.
5. Daemon restarts, replays all pending perms to the plugin on reconnect.
6. Plugin now has two copies of the same pending (one from the original event, one from replay).

**Fix:** Store the pending immediately in `permissionBySession` *before* awaiting repaints. Move line 309 above line 327. Or, on WS reconnect (via the "state" event handler), reconcile the local `permissionBySession` against the daemon's replay.

**Effort:** ~1 h (defensive reconciliation is cleaner than just reordering).

---

### 4. Unsafe JSON parsing in HTTP hook handler (daemon)

**File:** `daemon/src/server.ts:83–87`

**Issue:** The fetch handler casts the JSON result directly to `Record<string, unknown>` without schema validation. If Claude sends a hook payload with an unexpected structure (e.g., `session_id` is a number instead of a string), the downstream code may mishandle it.

**Impact:** Low. The code defensively checks types downstream (`typeof payload.session_id === "string"`), so malformed payloads are dropped silently. But this is brittle — if a field name changes in Claude's hook contract, we might not notice.

**Fix:** Adopt Zod or a similar runtime schema validator. Or at minimum, write a `validateHookPayload()` function that asserts the shape. This is already done in `claudeAiFetcher.ts` (lines 120–143) for Keychain JSON; apply the same pattern here.

**Effort:** ~2 h (schema definition + tests).

---

### 5. Daemon HTTP server not rate-limited (daemon)

**File:** `daemon/src/server.ts:63–112`

**Issue:** The `/hooks/:event` endpoint accepts POST from any origin without rate limiting or request-size checks. A local process can spam hook events, filling the state store or the event queue.

**Impact:** Low (localhost-only, attacker is already running code on the machine). But for belt-and-suspenders: add a Content-Length check and consider a token-bucket rate limiter.

**Fix:** 
- Add Content-Length check: `if (req.headers.get("content-length") > 1_000_000) return new Response("payload too large", { status: 413 })`.
- Per-session rate limit (optional, Phase 2+): track hook event timestamps per `session_id`, reject if > N events per second.

**Effort:** ~1 h (content-length is trivial; rate limiting is ~30 min).

---

## High-priority improvements

### A. HTTP hook migration (research doc Q7)

**Scope:** Switch from `curl` subprocess invocation to Claude Code's native `type: "http"` hooks.

**Why:** Removes the shell subprocess as a failure mode, aligns with Claude's native model, and lets us lean on Claude's 600 s hook timeout instead of the daemon's artificial 590 s cap.

**Status:** Code is already prepared. See section 7 for the full plan.

**Effort:** ~2 h (config generation, test updates, install script).

---

### B. Daemon/plugin error observability (research doc Q5)

**Scope:** Add `uncaughtException` + `unhandledRejection` handlers (see Critical Finding #1), and ensure both write to their respective log files with timestamps.

**Status:** Partially done in plugin (plog function exists, line 18), zero effort for daemon.

**Effort:** ~1 h.

---

### C. Plugin WS reconnect reconciliation (research doc Q7, permission-relay correctness)

**Scope:** When BridgeClient reconnects, reconcile `permissionBySession` against the daemon's replayed pending-permission events to avoid duplicate entries or missed state.

**Status:** Deferred until Phase 4 (blocking semantics). Implement now defensively.

**Effort:** ~1–2 h.

---

### D. Audit permission rules for "ask" (research doc Q2)

**Scope:** Verify that the test / integration user's `~/.claude/settings.local.json` does NOT have `ask` rules on the tools ClaudeDeck is designed to approve (Bash, Edit, etc.). If it does, the Stream Deck's permission decision is ignored by Claude.

**Status:** Documented in research doc, not yet validated in test suite.

**Effort:** ~2 h (add a doctor check or CLI helper).

---

## Medium-priority improvements

### 1. Type safety: `any` and unsafe casts in plugin

**File:** `plugin/src/plugin.ts:217, 256`

**Issue:** 
- Line 217: `const key = visible as { coordinates?: { column: number; row: number } }` — unsafe cast.
- Line 256: `visible as { showOk: () => Promise<void> }` — repeats the cast pattern.

These are the SDK's `streamDeck.actions.visible` items, which are strongly typed but we're side-casting for ad-hoc property access.

**Impact:** Low. These casts work in practice, but break static analysis. The SDK should provide a type-guard or helper.

**Fix:** Define a type union: `type VisibleAction = typeof visible & { coordinates?: { column: number; row: number }; showOk?: () => Promise<void> }`, then use it consistently. Or wrap the SDK's action type with our own interface.

**Effort:** ~1 h.

---

### 2. Session LRU eviction bias (daemon + plugin)

**File:** `daemon/src/stateStore.ts:118–128` and `plugin/src/sessionSlots.ts:92–109`

**Issue:** Both use `lastActivityAt` to decide eviction, but the tie-breaker (iteration order) is implicit and differs between the two classes:
- Daemon re-orders the Map on re-register (line 45–46), so iteration order changes.
- Plugin preserves insertion order (line 42–49 comment).

If a session's `lastActivityAt` is tied, the daemon evicts one session and the plugin evicts another. Over time, the two views can diverge.

**Impact:** Low (ties are rare, and divergence is harmless — the plugin just shows a stale session for a moment). But it's surprising.

**Fix:** Add an explicit tie-breaker field: `evictedAt: number`. Initialise on first eviction, use it as the secondary sort key.

**Effort:** ~1 h.

---

### 3. BridgeClient reconnect backoff is deterministic, not jittered enough

**File:** `plugin/src/bridgeClient.ts:136–142`

**Issue:** The jitter is `1 + (Math.random() * 0.4 - 0.2)`, which is ±20%. If N plugin instances reconnect simultaneously (unlikely, but possible on daemon restart), they'll all have correlated backoff and retry together, causing a thundering herd.

**Impact:** Very low (single daemon, single plugin instance in v1). But the formula is weak.

**Fix:** Use full jitter: `Math.random() * Math.min(this.maxBackoffMs, this.backoffMs)` instead of applying jitter to an already-exponential delay. See AWS SDK v3 for reference.

**Effort:** ~30 min.

---

### 4. Plan usage poller: no error backoff

**File:** `daemon/src/planUsagePoller.ts:76–88`

**Status:** Deferred as `deferred.md` §5.3 ("Poller retry / backoff"). Current behavior is emit error and retry at the next tick.

**Context:** If the endpoint is broken, we spam the WS with `plan:error` every 60 s. The plugin shows "error" repeatedly, which is fine UX-wise, but the log grows.

**Fix (deferred):** Exponential backoff with a cap (e.g., max 8× the configured interval). Implement in Phase 5.3.

**Effort:** ~1 h (deferred).

---

### 5. Config file logging not implemented

**File:** `daemon/src/config.ts:5–24`

**Issue:** The `logging` section in config (level, file path) is parsed but never used. The daemon logs via `console.log` / `console.error`, not to the configured file.

**Impact:** Low. Logs go to macOS stderr/launchd logs, which is fine for v1. But the config is misleading.

**Fix:** Either remove the config section (and hard-code to stdout), or implement actual file logging. If kept, add a simple `appendFileSync` wrapper (pattern already exists in plugin's `plog` function).

**Effort:** ~2 h (implement properly) or ~15 min (remove if not needed).

---

## Low-priority / style issues

### 1. Unused config fields

**File:** `daemon/src/config.ts`

The `logging` section is parsed but not used. Decide: remove it or implement it.

---

### 2. Stale comment about PTY parser

**File:** `CLAUDE.md:96–97`

"The `⏺` state detector is new work in `daemon/src/ptyStateParser.ts` (Phase 1, not yet written)." — This file doesn't exist and is deferred. Update the comment or remove the reference.

---

### 3. Missing readonly on event emitter listeners

**File:** `daemon/src/bootstrap.ts:78–83`, `plugin/src/plugin.ts:251–353`

The event listeners use `poller.on()` and `bridge.on()`, but never unsubscribe. In a long-running daemon, if these are wired multiple times (unlikely but possible in tests), the listener list grows. Not a bug in v1, but consider: store the listener function and call `removeListener()` on shutdown, or use `once()` where appropriate.

**Effort:** ~30 min (low priority).

---

### 4. Inconsistent error logging styles

**File:** Multiple files

Some errors use `console.error()`, others use `plog()` (plugin only). Standardize on a single pattern or document the convention.

---

## Test coverage gaps

### 1. Integration: concurrent tool calls on one session

**Gap:** No test for two `PreToolUse` events arriving while the first is still pending. Expected behavior: both should queue in `pendingBySession` (plugin) and the daemon should hold both HTTP responses open until either times out or a decision arrives.

**File affected:** `daemon/src/server.ts`, `plugin/src/plugin.ts`  
**Priority:** Medium (Phase 4, when blocking semantics matter).

**Covered test:** `daemon/src/server.test.ts:127–160` tests a single PreToolUse → WS respond → HTTP response. No concurrent variant.

---

### 2. Integration: WS disconnect during PreToolUse hold

**Gap:** No test for the scenario where the WS drops mid-pending. Expected: daemon times out the HTTP response with empty body, plugin reconnects and re-syncs the pending from the daemon's replay.

**File affected:** `plugin/src/bridgeClient.ts`, `daemon/src/server.ts:235–240`  
**Priority:** High (Phase 1.5+).

---

### 3. Unit: multiple concurrent permission:respond commands

**Gap:** The idempotency guard at `server.ts:217` (`if (resolved) return`) is tested implicitly in the concurrent-respond test, but there's no explicit test of "second respond after first was processed."

**Priority:** Low (current behavior is correct, but worth a unit test for clarity).

---

### 4. Plugin: event handler errors do not crash

**Gap:** No test for a malformed event (e.g., missing `sessionId` field in `session:update`). Plugin's event handler at line 262 should not crash; it should log and continue.

**File affected:** `plugin/src/plugin.ts:262–353`  
**Priority:** Low.

---

## HTTP hook migration plan

**Current state:** Hooks use `curl -sf -X POST http://127.0.0.1:9127/hooks/:event`.

**Target state:** Hooks use `type: "http"` with the same URL.

### Changes required

#### 1. Hook config generation (`hooks/install.ts`)

**File:** `hooks/install.ts:48–57`

Change from command-based to HTTP:

```typescript
export function buildClaudedeckHookEntry(event: HookEvent, port: number): ClaudeHookHTTP {
  return {
    type: "http",
    url: `http://127.0.0.1:${port}/hooks/${event}`,
    timeout: 600_000,  // Claude's native default, in ms; our daemon respects this
  };
}
```

Update the `ClaudeHookEntry` types to support both command and HTTP.

**Effort:** ~30 min.

---

#### 2. Server handler: no change needed

**File:** `daemon/src/server.ts:77–109`

The HTTP handler already reads the POST body and returns JSON. No changes. The hook will POST the same JSON payload, and we'll return the same response body.

---

#### 3. Tests: update to simulate HTTP hooks

**File:** `daemon/src/server.test.ts`

The tests already POST to `/hooks/:event`, so they'll work as-is. No code changes, but add a note: "These tests now represent the new HTTP hook behavior."

---

#### 4. CLI install flow: verify hook type

**File:** `cli/src/install.ts`

After writing the config, add a sanity check: log which hooks were installed (count by type). Example: "Installed 7 HTTP hooks (no commands)."

**Effort:** ~30 min.

---

#### 5. Documentation

**File:** `README.md`, `docs/ci.md`

Add a release note: "Hooks now use Claude Code's native HTTP hook type instead of shell commands. No user-visible change, but more robust."

---

### Testing the migration

1. Run `make install-dev` to write hooks.
2. Verify `~/.claude/settings.local.json` has `"type": "http"` in each hook entry.
3. Start a fresh Claude session and trigger a tool call.
4. Confirm `claudedeck status` sees the session.
5. Run `make roundtrip` (which sends a synthetic hook) and confirm it works.

**Effort:** ~1 h total (30 min code, 30 min testing + docs).

---

## Prioritized punch list

1. **URGENT** — Add `uncaughtException` / `unhandledRejection` handlers to daemon + plugin. (**30 min**)
2. **HIGH** — Clarify permission-timeout race condition comment or refactor. (**15 min**)
3. **HIGH** — Plugin WS reconnect: reconcile `permissionBySession` against daemon replay. (**1–2 h**)
4. **HIGH** — Add Content-Length check to `/hooks/:event` POST handler. (**15 min**)
5. **MEDIUM** — Implement HTTP hook migration. (**1.5 h**)
6. **MEDIUM** — Audit test user's `~/.claude/settings.local.json` for `ask` rules on target tools. (**2 h**)
7. **MEDIUM** — Add unsafe JSON parsing validator (or Zod) to hook handler. (**2 h**)
8. **LOW** — Deduplicate plugin action unsafe casts with a type helper. (**1 h**)
9. **LOW** — Resolve session LRU eviction tie-breaker inconsistency. (**1 h**)
10. **LOW** — Improve BridgeClient reconnect jitter formula. (**30 min**)
11. **DEFERRED** — Plan poller error backoff (Phase 5.3). (**1 h**)
12. **DEFERRED** — Daemon file-based logging (Phase 2+). (**2 h**)

---

## Specific findings by file

### daemon/src/index.ts
- **Missing error handlers** (lines 10–32) — see Critical Finding #1.

### daemon/src/server.ts
- **Race condition in permission timeout** (lines 213–248) — see Critical Finding #2.
- **Unsafe JSON parsing** (lines 83–87) — see Critical Finding #4.
- **No rate limiting on /hooks** — see Critical Finding #5.
- **WS replay logic is solid** (lines 129–143) but assumes the plugin state is already clean.

### daemon/src/stateStore.ts
- **Async-safe:** Uses a simple Map and EventEmitter. No race conditions detected. The class is pure and well-tested.
- **LRU tie-breaker bias** (line 118–128) — see Medium Finding #2.

### daemon/src/hookDispatch.ts
- **Sound state machine.** PreToolUse → "tool" state is correct; PostToolUse clears pending. No issues.

### daemon/src/bootstrap.ts
- **Clean initialization.** Plan poller wiring is correct. No issues.

### daemon/src/claudeAiFetcher.ts
- **Defensive JSON parsing** (lines 120–143). This is a good pattern; apply it to hook handler (Critical Finding #4).
- **Timeout handling.** Uses `AbortSignal.timeout()`, which is modern and correct.

### plugin/src/plugin.ts
- **Missing error handlers** (lines 1–25) — see Critical Finding #1.
- **WS reconnect incomplete** (lines 89–143) — see Critical Finding #3.
- **Unsafe action casts** (lines 217, 256) — see Medium Finding #1.
- **Event handler concurrency:** Uses `void` to fire async repaints without waiting. This is intentional (non-blocking UI updates), but means errors in repaints are swallowed. Acceptable for v1.

### plugin/src/bridgeClient.ts
- **Reconnect logic is solid:** exponential backoff, jittered, with reasonable caps.
- **Jitter formula is weak** (line 136) — see Medium Finding #3.
- **No connection pooling needed:** single daemon, single plugin instance.

### plugin/src/sessionSlots.ts
- **Async-safe:** Simple Map, pure functions. No issues.
- **LRU insertion-order preservation is correct** (comment at line 41–42).

### hooks/install.ts
- **HTTP hook migration ready** (lines 48–57) — see section 7.
- **Tag-based uninstall is clever.** Allows re-installation without losing user hooks.

### cli/* (all files)
- **No critical issues.** Install logic is clean, doctor checks are comprehensive.

---

## Conclusion

ClaudeDeck's core permission-relay path and state machine are well-designed and thoroughly tested. The most urgent work is defensive: adding error handlers so transient bugs don't trigger silent restarts, and reconciling plugin WS state on reconnect. The HTTP hook migration is a polish pass, not urgent. Security is adequate for localhost-only operation. Once error handling and WS reconciliation are in place, the codebase is solid for Phase 2 (plugin registration + UI).
