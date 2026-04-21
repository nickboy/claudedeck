# Deferred work — deliberate scope reductions

A living list of features scoped out of the current phase on purpose.
Each entry includes what was skipped, why, what must be true to
reconsider, and the rough effort to add later. Do not delete entries
here just because the work eventually lands — instead, note the commit
or PR that closed them.

---

## 1. PTY-based state detection (`ptyStateParser`)

**What:** Parse Claude Code's TUI output for `⏺` state markers and
derive `SessionState` transitions from the stream (AgentDeck's approach
in `bridge/src/`).

**Status:** Skipped in Phase 1 (2026-04-19).

**Why:** Claude Code hooks already fire for every state transition we
care about (`SessionStart`, `UserPromptSubmit`, `PreToolUse`,
`PostToolUse`, `Stop`, `SessionEnd`, `Notification`). The hook signal
is authoritative, synchronous, and schema-stable. Parsing PTY output
would duplicate that signal and add a marker-format-drift risk.

**Reconsider when:**

- Claude Code changes its hook contract in a way that leaves gaps
  (e.g. removes `Stop`).
- We need to expose Claude's live visible output to the Stream Deck
  (e.g. a MENU "peek at current thinking" overlay) — in that case we
  need the text, not the state, and PTY capture is relevant.
- We want to detect states hooks can't surface, like a crashed Claude
  that never fired `Stop`.

**Effort to add later:** ~2–3 h (parser + fixture-based tests). The
borrowed `ptyRingBuffer` is already in the repo and already tested,
so the state parser sits on top of it.

---

## 2. Daemon-managed PTY wrapping of Claude Code (`ptyManager`)

**What:** Have `claudedeck claude` spawn the `claude` CLI inside a
`node-pty` instance managed by the daemon, so the daemon can read raw
PTY output and control the subprocess lifecycle directly.

**Status:** Skipped in Phase 1 (2026-04-19).

**Why:**

- Hooks deliver all the state + tool metadata the Stream Deck needs.
- PTY wrapping adds real cost on macOS: signal forwarding, terminal
  resize propagation, handling Ghostty tab close vs. daemon shutdown,
  making `claudedeck claude` behave identically to plain `claude`.
- Users might spawn Claude through their own aliases or scripts; any
  design that requires `claudedeck claude` is fragile.

**Alternative in use:** `claudedeck claude` simply `exec`s `claude`
with a couple of env vars set. The daemon observes everything through
hooks, regardless of how Claude was started.

**Reconsider when:**

- We need to forward Stream Deck input (e.g. permission decisions via
  physical keys) in a way that requires writing to Claude's stdin
  programmatically.
- We want a "`claudedeck` owns the session" model where killing the
  daemon kills all children.
- Ghostty-window-focus on Stream Deck key click (Phase 6 stretch)
  needs PID tracking that hooks don't provide.

**Effort to add later:** ~2 h (spawn + resize + cleanup). Can coexist
with the current exec-through design if we gate it behind a config
flag.

---

## 5.2. Real Anthropic OAuth usage endpoint — IMPLEMENTED

Originally deferred in Phase 5.1 with a stub fetcher. Now implemented
in `daemon/src/claudeAiFetcher.ts`:

- Endpoint: `GET https://api.anthropic.com/api/oauth/usage`
- Auth: OAuth access token from macOS Keychain service
  `Claude Code-credentials` (written by `claude login`), passed as
  `Authorization: Bearer ...`.
- Required `anthropic-beta: oauth-2025-04-20` header set.
- Response parsed into three metrics: `fiveHour`, `sevenDay`,
  `extraUsage`.
- Defensive field-name handling (snake_case / camelCase variants).

Protocol knowledge borrowed from AgentDeck (see NOTICE.md); the
implementation itself is original.

---

## 3. Blocking permission round-trip on the hook HTTP endpoint — IMPLEMENTED (gated)

**What:** When `PreToolUse` POSTs to `http://127.0.0.1:9127/hooks/PreToolUse`,
the daemon holds the HTTP response open, broadcasts
`permission:pending` to the plugin over WebSocket, and writes the
plugin's `allow|deny|ask` decision back as the HTTP response body:
`{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"…"}}`.
The hook script then echoes that body to its own stdout so Claude Code
reads the decision and acts. Claude is paused until a physical key is
pressed.

**Status:** Implemented in Phase 4 (`feat/phase-4-permission`), briefly
reverted to fire-and-forget on 2026-04-20 when the 30 s `ask`-on-timeout
caused spurious terminal prompts, then restored in gated form on
`feat/permission-gate` with three behavioural guards:

1. Block only when a plugin is actually subscribed (`sockets.size > 0`).
   Hook-fires-with-no-plugin → immediate `{received:true}`, no hang.
2. Timeout shortened from 30 s → 5 s. A missed key press costs at most
   5 s before Claude falls through to its allow-list.
3. Timeout body is `{received:true}` (empty), NOT
   `{"hookSpecificOutput":{"permissionDecision":"ask"}}`. "ask" forces
   a terminal prompt for every tool call; empty lets Claude use its
   own rules transparently.

A plugin press within the window still writes the proper
`hookSpecificOutput` decision and gates Claude. If you need to extend
the timeout, pass `permissionTimeoutMs` to `startServer`.

**Why:** In Phase 1 there is no Stream Deck plugin connected to the
daemon yet (plugin scaffold is Phase 2, permission keys are Phase 4).
A blocking hook with no responder would hang Claude indefinitely.
Fire-and-forget keeps Claude usable while the state machine is
exercised end-to-end.

**Current behaviour for `PreToolUse`:**

1. Daemon parses hook JSON posted to `/hooks/PreToolUse`.
2. `stateStore.update(sessionId, { state: "tool", pendingPermission })`
   — observable by WS subscribers via `permission:pending`.
3. Daemon returns HTTP 200 `{"received":true}` immediately.
4. Hook script exits 0 (Claude interprets as implicit allow).
5. `pendingPermission.respond` is a no-op stub for now.

**Reconsider when:**

- Phase 4 (permission keys) lands in the plugin.
- At that point the `/hooks/PreToolUse` handler must:
  - Register a timeout (config-driven; default 30 s) that auto-responds
    `ask` so Claude never hangs.
  - Keep the HTTP response pending until either the WS handler receives
    a `permission:respond` command or the timeout fires.
  - Reply with the `hookSpecificOutput` JSON body before closing the
    HTTP response.
  - Populate the `respond` callback on the stored `PendingPermission`
    so the WS command handler can resolve it.

**Effort to add later:** ~1–2 h including tests. State-store schema
already supports it (the `respond` callback is in the
`PendingPermission` type today).

---

## 4. SQLite persistence for `stateStore`

**What:** Persist session history, focus state, and pending
permissions across daemon restarts.

**Status:** Skipped in v1 (upstream plan §3.5, §5.1.5).

**Why:** In-memory is sufficient while daemon uptime is co-terminous
with a user's workday. macOS sleep/wake is handled via WS reconnect,
not persistence.

**Reconsider when:**

- Users need post-restart session recovery.
- We want historical stats on the Stream Deck (session counts, total
  permission requests today, etc.).

**Effort to add later:** ~2 h. The `StateStore` class interface was
designed so a SQLite-backed implementation is a drop-in swap (same
`register / update / remove / focus / get / list` surface).

---

## 5. Hook config hot-reload for running Claude sessions

**What:** Claude Code reads `~/.claude/settings.local.json` once at
session start. Hook entries added after a session is running **do not
take effect in that session** until Claude is restarted.

**Status:** Known limitation of Claude Code (not our bug); observed
while bringing up Phase 1.5 on 2026-04-19.

**Why it bites us:** Right after `./install.sh`, any Claude session
that was already open will keep sending hooks through its
pre-install config (i.e. no hooks), and `claudedeck status` stays at
`sessions: 0` for those sessions. Freshly-opened Claude sessions
register correctly.

**Reconsider when:**

- Claude Code ships a hot-reload for settings (tracked upstream — no
  ETA).
- We want to proactively tell the user "you have stale sessions, please
  restart them". Could be a \`claudedeck doctor\` check that diffs
  active WS clients vs. known-but-unregistered \`claude\` PIDs
  (requires PID-of-running-claude discovery; non-trivial).

**Workaround for testers:** document this in README (done) and have
\`claudedeck doctor\` note "waiting for first hook" when daemon is up
but hooks have never been received.

**Effort to add detection:** ~1 h for the doctor check. Full upstream
hot-reload is out of our hands.

## 5.2 Real claude.ai plan-usage endpoint adapter

**What:** Replace the placeholder URL + JSON shape in
`daemon/src/claudeAiFetcher.ts` with the real claude.ai endpoint that
returns Claude Max plan usage (5h session, weekly all/Sonnet/Design,
daily routines).

**Status:** Deferred in Phase 5 (2026-04-19). The fetcher currently
targets `https://claude.ai/api/organizations` and expects a shape
aligned with `parsePlanUsageResponse`'s fixture. The poller, wire-up,
and WS contract (`plan:update` / `plan:error`) are fully in place, so
swapping the adapter is a localised change.

**Why deferred:** The exact endpoint URL and JSON shape aren't
public. Nick needs to capture them from a logged-in claude.ai
session (DevTools network tab) before we can write an accurate
parser.

**Reconsider when:** Nick has captured a real response payload. At
that point, update `parsePlanUsageResponse` and its fixture in
`claudeAiFetcher.test.ts` in lockstep. No change needed to the
poller, bootstrap, or WS contract.

**Effort to add later:** ~1 h once the shape is known (adapter is
already pure and well-tested).

---

## 5.3 Poller retry / backoff

**What:** On a run of consecutive `plan:error` events, back off the
polling interval with jitter and cap so a broken endpoint doesn't
flood the WS with error events every 60s.

**Status:** Deferred in Phase 5 (2026-04-19). Current policy is
emit-an-error-and-wait-next-tick — simple and good enough while the
endpoint is being stabilised.

**Reconsider when:** Real deployment shows error floods, or the
plugin starts UX-ifying the error stream (e.g. turning keys red after
N consecutive failures).

**Effort to add later:** ~1 h (exponential backoff with jitter, cap
around the configured interval × 8).

---

## 6. macOS Keychain-backed cookie storage

**What:** Store the `claude.ai` session cookie (used by the plan-usage
poller, Phase 5) in the macOS Keychain instead of a chmod 600 plain
file at `~/.claudedeck/cookie`.

**Status:** Skipped in v1.

**Why:** Plain file is already chmod 600 (owner-only read/write), and
Keychain integration requires Swift/ObjC bridging that breaks the
"single Bun binary" distribution goal.

**Reconsider when:**

- Users complain about cookie theft by co-resident processes.
- We're already shipping native macOS-Swift code for another reason.

**Effort to add later:** ~2 h via `security` CLI shell-out; ~4 h via
native Swift module.
