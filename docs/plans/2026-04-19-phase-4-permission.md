# Phase 4 — Permission keys (physical round-trip)

**Goal:** Turn the `PreToolUse` hook from fire-and-forget into a
blocking round-trip so the three physical keys (11–13: YES / NO /
ALWAYS) actually gate Claude Code's tool execution. Daemon holds the
HTTP response open; plugin answers via WS; daemon writes the
`hookSpecificOutput` JSON and Claude acts on it.

## Status (live)

**Branch:** `feat/phase-4-permission`
**Depends on:** Phase 2 (plugin scaffold + bridgeClient)
**Undoes:** `docs/deferred.md` §3 (removes the deferral; implementation lands here)

## Architecture

```
Claude Code                    Daemon                          Plugin (WS)
    │                             │                                │
    │  hook curl POST (PreTool)   │                                │
    ├────────────────────────────►│                                │
    │                             │ store pendingPermission        │
    │                             │ emit permission:pending ───►───┤
    │                             │                                │
    │    (HTTP response held)     │ setTimeout(30s → ask)          │
    │                             │                                │
    │                             │◄─ ws: permission:respond ──────┤  (key press)
    │                             │ call pendingPermission.respond │
    │◄─── HTTP 200 body:          │                                │
    │  {"hookSpecificOutput": ... │                                │
    │    "permissionDecision":    │                                │
    │     "allow|deny|ask"}}      │                                │
    │  (curl prints body to       │                                │
    │   stdout; Claude reads)     │                                │
```

If nothing responds within 30s the daemon auto-returns `ask`, so
Claude never hangs even if the plugin is offline / daemon is
restarted mid-request.

## Daemon changes

### `daemon/src/hookDispatch.ts`

Extend signature:
```ts
export type HookRespond = (body: Record<string, unknown>) => void;

export function dispatchHook(
  event: string,
  payload: HookPayload,
  store: StateStore,
  respond?: HookRespond,
): void;
```

If `event === "PreToolUse"` AND `respond` is provided, build a
`PendingPermission` whose `respond` closure writes the expected
`hookSpecificOutput` shape through `respond(...)`. Without a respond
(legacy fire-and-forget, still used by tests and the `Notification`
path), the no-op stub is preserved.

### `daemon/src/server.ts`

`POST /hooks/:event` special-cases `PreToolUse`: returns a promise
that resolves when either (a) `permission:respond` comes over WS, or
(b) a 30s timer fires with `decision:"ask"` and reason
`"daemon timeout (no responder in 30s)"`.

Every other event stays fire-and-forget — immediate 200 with
`{received: true}`, same as Phase 1.

### `hooks/install.ts`

Current curl command silences stdout (`>/dev/null 2>&1 || true`).
**Change to `2>/dev/null || true`** — stdout must pass through so
Claude sees the daemon's `hookSpecificOutput` JSON. Fire-and-forget
events return `{received:true}` which has no `hookSpecificOutput` and
therefore has no effect on Claude, so it's safe to emit everywhere.

Marker tag `# claudedeck-hook` stays on the end so install/uninstall
recognition logic is unchanged.

### `docs/deferred.md` §3

Replace the "deferred" block with a one-liner "Implemented in Phase 4
(PR #N)" and keep a backlink to this plan doc.

## Plugin changes

### `plugin/src/actions/permission.ts` + test (NEW)

Pure render fn `renderPermissionKey(kind, pending)` returns
`{ title, highlight, pulse }`:

- `kind = "yes" | "no" | "always"`
- No pending → `{ title: kind.toUpperCase(), highlight: false, pulse: false }`
- Pending → `{ title: "YES → S1" / "NO → S1" / "ALL → S1", highlight: true, pulse: false }`
  where the suffix is derived from the focused session (or, if no
  session is focused, the most-recent `permission:pending` event's
  sessionId).

SDK adapters: 3 separate action classes `PermissionYesAction`,
`PermissionNoAction`, `PermissionAlwaysAction` with distinct UUIDs
`com.nickboy.claudedeck.permission.yes` / `.no` / `.always`.
`onKeyDown` sends a `permission:respond` WS command with
`{sessionId, decision}`.

### `plugin/src/plugin.ts`

- Track last-seen `permission:pending` event target and current
  `session:focus` target in module-level state.
- On `permission:pending` → re-render 3 permission actions.
- On `permission:resolved` → back to dim.
- Register all 3 action classes.

### `plugin/com.nickboy.claudedeck.sdPlugin/manifest.json`

Append three action entries alongside the existing Placeholder and
(Phase 3) SessionSlot. UUID and tooltip per action.

## Tests

- `hookDispatch.test.ts` — 2 new cases: PreToolUse with respond
  callback, PreToolUse without respond (legacy fire-and-forget).
- `server.test.ts` — 2 new cases: (a) PreToolUse with ws
  `permission:respond` returns the expected hookSpecificOutput JSON;
  (b) PreToolUse with no responder resolves with `ask` after timeout.
  Timeout shortened to 50 ms in tests via an injected clock or by
  making the timeout configurable in `startServer`.
- `renderPermissionKey.test.ts` — 6+ cases: each kind × {no-pending,
  pending}, truncation, unknown sessionId.
- `hooks/install.test.ts` — assert the generated command no longer
  has `>/dev/null` and still has `|| true`.

## Manual verification

1. `make plugin && make plugin-restart`
2. In new Ghostty `claude` session ask it to run Bash. YES/NO/ALL
   keys light up.
3. Press YES → tool runs. Press NO in another prompt → Claude
   reports deny. Press ALWAYS → tool runs AND future identical
   requests auto-allow via Claude's internal policy.

## Commit strategy

Single branch, single PR.

1. `feat(daemon): blocking PreToolUse round-trip with 30s fallback`
2. `feat(plugin): permission key actions + renderPermissionKey`
3. `chore(hooks/install): preserve curl stdout so hook responses reach Claude`
4. `docs: Phase 4 plan + deferred.md §3 resolved`

## Risks

- Manifests from Phase 3 and Phase 5 may conflict on merge —
  trivial to resolve (JSON array append).
- If the plugin never connects, the 30 s timeout makes tool calls
  slow for 30 s and then proceeds. Safe but annoying. Mitigation: a
  separate config option `plan.permission_timeout_ms` at v1.1.
