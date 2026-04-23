# 2026-04-21 — Yes-button bug investigation (action brief for Claude Code)

**Symptom reported by Nick:** When a Claude Code session is waiting on a
PreToolUse permission and Nick presses the Yes key on the Stream Deck,
Claude does not proceed. Sometimes the Stream Deck shows the green OK
checkmark, sometimes nothing visible happens.

**How this doc was produced:** The code paths below were verified by
reading the actual source files (not inferred from documentation or
subagent reports). File paths and line numbers are current as of commit
HEAD on 2026-04-21.

**Related docs:**

- `docs/2026-04-21-hooks-plugin-research.md` — Claude Code hook + SDK behavior research.
- `docs/2026-04-21-code-review.md` — full code review (contains one stale claim corrected below).

---

## Corrections to existing project docs

### CLAUDE.md is stale on the PreToolUse timeout

**File:** `CLAUDE.md`, "Known limitations" section, third bullet.

**What it says (stale):** *"PreToolUse is gated on plugin subscription
with a 5 s cap. When a Stream Deck plugin is connected (`subs > 0`),
the daemon holds the hook HTTP response for up to 5 s waiting for a
physical key press..."*

**What the code actually does:** The cap is **590 seconds**, not 5.
See `daemon/src/server.ts:28` and `:100`:

```typescript
// Default 590s — 10s under Claude Code's own 600s hook timeout
// (verified on 2026-04-21 at code.claude.com/docs/en/hooks-guide).
permissionTimeoutMs?: number;
...
return await handlePreToolUse(payload, store, opts.permissionTimeoutMs ?? 590_000);
```

The comment block at `server.ts:17-27` documents the iteration history:
earlier versions used 5 / 20 / 60 / 300 s and all had the same problem
— user's press landing after the daemon's timeout but while Claude was
still waiting. The current 590 s is deliberately 10 s under Claude's
own 600 s hook timeout so any press within the window Claude would
accept also reaches the daemon in time.

**Action:** Update the CLAUDE.md bullet to reflect 590 s. Also update
`docs/2026-04-21-code-review.md` (top suspect previously listed as
"5 s cap") and `docs/2026-04-21-hooks-plugin-research.md` if it echoes
the same number.

---

## Verified end-to-end code path

Numbered steps correspond to real code. Line numbers verified by
reading the files directly.

1. **Plugin key press** — `plugin/src/plugin.ts:116-128`
   ```typescript
   override async onKeyDown(ev: KeyDownEvent): Promise<void> {
     const target = currentPending();
     plog(`keyDown permission.${this.kind} focused=... target=... totalPending=...`);
     if (!target) return;
     bridge.send({
       type: "permission:respond",
       sessionId: target.sessionId,
       decision: PERMISSION_DECISION[this.kind],
     });
     await ev.action.showOk();
   }
   ```

2. **Bridge dispatch** — `plugin/src/bridgeClient.ts:89-96`
   ```typescript
   send(cmd: WsCommand): void {
     const serialised = JSON.stringify(cmd);
     if (this.state === "connected" && this.socket) {
       this.socket.send(serialised);
     } else {
       this.outbound.push(serialised);
     }
   }
   ```

3. **Daemon WS command router** — `daemon/src/server.ts:145-154, 178-206`
   ```typescript
   case "permission:respond": {
     const session = store.get(cmd.sessionId);
     const hasPending = !!session?.pendingPermission;
     console.log(`ws-cmd permission:respond sid=... decision=... hasPending=${hasPending}`);
     if (!session?.pendingPermission) return;
     session.pendingPermission.respond(cmd.decision, cmd.reason);
     store.update(cmd.sessionId, { pendingPermission: null, state: "thinking" });
     return;
   }
   ```

4. **Response body written** — `daemon/src/hookDispatch.ts:26-37`
   ```typescript
   function permissionResponseBody(decision, reason): Record<string, unknown> {
     return {
       hookSpecificOutput: {
         hookEventName: "PreToolUse",
         permissionDecision: decision,
         permissionDecisionReason: reason ?? `Stream Deck ${decision}`,
       },
     };
   }
   ```
   Format matches Claude Code v2.1.116 spec — verified against
   `code.claude.com/docs/en/hooks`.

5. **HTTP response closed** — `daemon/src/server.ts:216-221`
   ```typescript
   const finalise = (body: Record<string, unknown>): void => {
     if (resolved) return;
     resolved = true;
     clearTimeout(timer);
     resolve(Response.json(body));
   };
   ```
   `resolved` guard prevents double-close race between WS response path
   and timeout path.

---

## Three real suspects, ranked by likelihood

### Suspect A — `showOk()` masks silent failure when bridge is disconnected

**Files:** `plugin/src/plugin.ts:116-128`, `plugin/src/bridgeClient.ts:89-96`

**What's wrong:** `bridge.send()` does not report whether the command
reached the daemon. When `bridge.state !== "connected"`, it silently
pushes into the `outbound` queue. The queue is only flushed on the
next successful reconnect (`bridgeClient.ts:106-107`). Meanwhile the
`onKeyDown` handler **always** calls `await ev.action.showOk()` at
line 127 — the green checkmark fires regardless of whether the
command was transmitted. From the user's POV: "I pressed Yes, the
button confirmed the press, but Claude never proceeded."

Compounding this: there is no visible indicator on the permission
keys showing that the bridge is disconnected. The keys look the same
whether WS is live or dead.

**How to confirm:**

```bash
# After a failed press:
grep "keyDown permission" ~/.claudedeck/plugin.log | tail
# You'll see the press was logged by the plugin...

grep "ws-cmd permission:respond" ~/.claudedeck/daemon.log | tail
# ...but the daemon never saw the command.

grep -E "(ws open|ws close)" ~/.claudedeck/daemon.log | tail -10
# Should show an open with no subsequent close. If the last line is
# a close without a matching open after, bridge is down.
```

**Fix:**

1. In `plugin/src/bridgeClient.ts`, change `send()` to return a
   `boolean` (or throw) so callers can tell if the command actually
   went out:
   ```typescript
   send(cmd: WsCommand): boolean {
     const serialised = JSON.stringify(cmd);
     if (this.state === "connected" && this.socket) {
       this.socket.send(serialised);
       return true;
     }
     this.outbound.push(serialised);
     return false;
   }
   ```

2. In `plugin/src/plugin.ts:116-128`, branch on the return value:
   ```typescript
   override async onKeyDown(ev: KeyDownEvent): Promise<void> {
     const target = currentPending();
     plog(...);
     if (!target) {
       await ev.action.showAlert();
       return;
     }
     const sent = bridge.send({ type: "permission:respond", sessionId: target.sessionId, decision: PERMISSION_DECISION[this.kind] });
     if (!sent) {
       plog(`keyDown permission.${this.kind} DROPPED (bridge=${bridge.state})`);
       await ev.action.showAlert();
       return;
     }
     await ev.action.showOk();
   }
   ```

3. In `plugin/src/actions/permission.ts`, update `renderPermissionKey`
   so the idle/pending render also knows `bridgeState`. When the
   bridge is disconnected, append a marker to the title (e.g. `!YES`
   or `YES\n(off)`) so the user can see the bridge is down at a
   glance without pressing.

### Suspect B — No focused session means press is silently swallowed

**File:** `plugin/src/plugin.ts:89-94, 116-121, 303-331`

**What's wrong:** `currentPending()` at line 89-94 returns `undefined`
if `focusedSessionId` is undefined OR the focused session has no
pending. When target is undefined, `onKeyDown` returns at line 121
**without** calling `showOk()` or `showAlert()`. User sees literally
nothing happen.

Auto-focus at lines 319-323 covers the common case but has a gap: it
only steals focus when the currently-focused session has no pending.
Two concurrent pendings → the second never auto-focuses. If the user
switched focus away, they can't retarget except by pressing a session
slot. Also, any race between `permission:pending` broadcast and the
key press can land the press before the auto-focus executes.

**How to confirm:**

```bash
grep "keyDown permission" ~/.claudedeck/plugin.log | tail -5
# Look for "target=none" — that's this bug.
```

**Fix:**

1. In `plugin/src/plugin.ts:116-128`, when target is undefined, call
   `showAlert()` so the user gets visible negative feedback (see
   Suspect A fix above — same change).

2. Consider a fallback policy for no-focus presses: if the user presses
   Yes with no focused session BUT there is exactly one session with a
   pending, target that session automatically. Only deadlock on
   ambiguous multi-pending. This keeps the "I just pressed Yes" path
   simple when only one decision is outstanding.

   In `plugin/src/plugin.ts:89-94`:
   ```typescript
   function currentPending(): PendingPermissionTarget | undefined {
     if (focusedSessionId) {
       const info = pendingBySession.get(focusedSessionId);
       if (info) return { sessionId: focusedSessionId, toolName: info.toolName };
     }
     // Fallback: exactly one pending, no ambiguity.
     if (pendingBySession.size === 1) {
       const [sessionId, info] = pendingBySession.entries().next().value ?? [];
       if (sessionId) return { sessionId, toolName: info.toolName };
     }
     return undefined;
   }
   ```

### Suspect C — `ask` rule in `settings.local.json` overrides hook `"allow"`

**Files:** `~/.claude/settings.local.json` (user-writable), `daemon/src/hookDispatch.ts:26-37` (correct, no change needed).

**What's wrong:** Per the research doc Q2, a matching `ask` rule in
`settings.local.json` forces Claude to show the terminal y/n prompt
**regardless** of what the PreToolUse hook returns. Claude Code
auto-writes `ask` rules under `permissions.ask` on first denial — it's
easy to accumulate them without noticing.

In this failure mode: the Stream Deck key works correctly (daemon logs
show `ws-cmd permission:respond ... hasPending=true`), the daemon
returns the correct JSON, but Claude still shows the terminal y/n. The
hook's `"allow"` is honored only as far as "no hook-level block" — the
`ask` rule still prompts.

**How to confirm:**

```bash
# Check what rules exist:
jq '.permissions' ~/.claude/settings.local.json

# Or, check both global and project-level:
jq '.permissions' ~/.claude/settings.local.json
jq '.permissions' .claude/settings.local.json 2>/dev/null
```

Look for any `ask` array entries matching the tool types that are
triggering the prompt (`Bash`, `Edit`, `Write`, etc.).

**Fix / mitigation:**

1. There is no code change in the daemon or plugin that can fix this
   — it's a Claude Code semantic. The response body is already
   correct.

2. Add detection to the CLI doctor (`cli/src/doctor.ts`). Read
   `~/.claude/settings.local.json` + `.claude/settings.local.json` in
   the cwd, and warn if `.permissions.ask` contains entries. Example
   message: *"Found 3 `ask` rules in settings.local.json. These
   override PreToolUse hook decisions — you will still see terminal
   y/n prompts for these tools even when pressing Yes on the Stream
   Deck. Consider removing them if you want ClaudeDeck to be the sole
   approval UI."*

3. (Optional) Document this explicitly in README.md's "Known gotchas"
   section.

---

## Suspect D — Protocol field-name mismatch (RULED OUT, but documented)

**Why it's in this doc even though it's ruled out:** AgentDeck had this
exact bug class and the symptom was identical to Nick's ("user presses
key, nothing happens"). Future maintainers should know how we verified
it doesn't apply here.

**AgentDeck precedent** — commit `c451cb5` (2026-04-11). Commit
message:

> "Respond command field name bug (the reason button presses didn't
> work). D200H sent `{type: "respond", response: key}` but bridge
> protocol defines `ResponseCommand.value` — commands were received
> with `cmd.value === undefined`. Changed to use `value` field."

Different device (Stream Deck D200H, not MK.2) but same monorepo and
same symptom class: plugin sends command, daemon receives it with the
wrong field name, silently no-ops.

**Why it can't happen in ClaudeDeck:** The `WsCommand` type is defined
once in `daemon/src/types.ts:71-78`:

```typescript
export type WsCommand =
  | { type: "session:focus"; sessionId: string }
  | {
      type: "permission:respond";
      sessionId: string;
      decision: PermissionDecision;
      reason?: string;
    };
```

Plugin imports this same type from `../../daemon/src/types` at
`plugin/src/plugin.ts:32-38`. The plugin's `onKeyDown` calls
`bridge.send({ type: "permission:respond", sessionId, decision })`
(plugin.ts:122-126) and the daemon destructures `cmd.sessionId` /
`cmd.decision` (server.ts:184, 196). TypeScript strict mode + a single
shared type definition makes a field-name drift impossible without a
deliberate refactor that breaks both sides.

**Minor note while we were here:** `PERMISSION_DECISION` at
`plugin/src/actions/permission.ts:35-39`:

```typescript
export const PERMISSION_DECISION: Record<PermissionKind, "allow" | "deny" | "ask"> = {
  yes: "allow",
  no: "deny",
  always: "allow",
};
```

`"always"` maps to `"allow"` — same as `"yes"`. There's no "allow and
remember for this tool" semantic wired through; pressing the ALL key
is identical to pressing YES from Claude's perspective. Not today's
bug, but worth a future ticket: real "allow always" would need the
daemon to add an entry to `permissions.allow` in
`~/.claude/settings.local.json` alongside returning the decision.

---

## Alternative architecture considered: PTY keystroke injection

For context, because it's come up: **AgentDeck does NOT return
`hookSpecificOutput` through the hook response at all.** For Claude
Code specifically, it writes the keystroke directly into Claude's PTY
(the user's terminal), as if the user typed `"y\r"` themselves.

Actual code, AgentDeck `bridge/src/adapters/pty-adapter.ts:116-119`:

```typescript
case 'respond':
  debug('adapter:pty', `respond: "${cmd.value}"`);
  this.ptyManager.write(cmd.value + '\r');
  return true;
```

**Pros of this approach:**

1. No HTTP response race — the keystroke reaches Claude's process
   directly, bypasses the hook return path entirely.
2. Works regardless of `~/.claude/settings.local.json` `ask` rules,
   because we're answering the *terminal prompt* Claude itself puts up,
   not trying to short-circuit it. Suspect C from above disappears.
3. Works for y/n, numbered options (1/2/3), multi-select — daemon
   just echoes whatever keystroke the key maps to.

**Cons of this approach:**

1. Requires a PTY attached to Claude. Breaks when Claude runs headless,
   in a container, over SSH without `-t`, or inside a wrapper that
   captures stdio (e.g., some VS Code configurations).
2. Keystroke echoes into the visible terminal — clutter.
3. Incompatible with ClaudeDeck's roadmap for remote / mobile
   approvers. Keystroke injection only works when the approver and
   Claude share a machine; `hookSpecificOutput` over HTTP works
   across hosts.
4. Race condition if the user is actively typing in the terminal when
   the daemon injects — the injected key can land in the wrong place.
5. No structured feedback path. Keystroke is fire-and-forget; the
   daemon can't tell from stdout whether Claude accepted or still
   prompted.

**Recommendation: do not switch.** ClaudeDeck's multihost posture and
the cross-machine ambitions in `docs/plans/*` both depend on the HTTP
response being the authoritative decision channel. The current
architecture is correct. The bug is in the plugin/daemon WS leg and
the observability gap around disconnects, not in the hook-response
choice.

## Ecosystem check — how others do it

All surveyed Claude Code permission-relay projects (besides AgentDeck's
PTY mode) use `hookSpecificOutput` JSON via stdout — same model as
ClaudeDeck:

- `kyujin-cho/claude-code-remote` — Telegram/Discord/Signal bot relay, hook stdout.
- `ldayton/Dippy` — local rule engine, hook stdout.
- `kornysietsma/claude-code-permissions-hook` — rule-based allow/deny, hook stdout.
- `liberzon/claude-hooks` — pattern-matching decomposer, hook stdout.

So ClaudeDeck's transport choice is the ecosystem default. The
architecture is right; we just have to make the local WS leg robust
enough (suspects A and B above).

---

## Diagnostic one-liner for next failure

Run this in one terminal before reproducing:

```bash
tail -f ~/.claudedeck/plugin.log ~/.claudedeck/daemon.log
```

Trigger the bug, then match the output against this decision tree:

| Plugin log | Daemon log | Suspect |
| --- | --- | --- |
| `keyDown permission.yes ... target=none` | (no new line) | B — no focused session |
| `keyDown permission.yes ... target=abc...` | (no `ws-cmd permission:respond` line) | A — bridge disconnected |
| `keyDown permission.yes ... target=abc...` | `ws-cmd permission:respond ... hasPending=false` | Pending already cleared (timeout, PostToolUse, or double-press) |
| `keyDown permission.yes ... target=abc...` | `ws-cmd permission:respond ... hasPending=true` | C — `ask` rule overriding; check settings |

---

## Punch list for Claude Code

In order. Items 1–3 are the primary bug fixes; 4–6 are cleanup.

1. **Update `CLAUDE.md` Known Limitations** — change the "5 s cap"
   bullet to describe the current 590 s behavior. Quote the comment
   block from `daemon/src/server.ts:17-27` so future readers don't
   have to rediscover it.

2. **Patch `plugin/src/bridgeClient.ts` `send()`** to return a
   `boolean` indicating whether the command was sent vs. queued. Add a
   unit test in `bridgeClient.test.ts` covering both branches.

3. **Patch `plugin/src/plugin.ts` `PermissionAction.onKeyDown`** to:
   - `showAlert()` when target is undefined (suspect B).
   - `showAlert()` when `bridge.send()` returns false (suspect A).
   - Only `showOk()` on successful send. Log the outcome.

4. **Add bridge-state indicator to permission keys.** In
   `plugin/src/actions/permission.ts`, thread `bridgeState` into
   `renderPermissionKey` and mark the title when disconnected. A
   subtle `!` prefix is fine; match existing title conventions.

5. **Extend `cli/src/doctor.ts`** to parse
   `~/.claude/settings.local.json` and the project-local
   `.claude/settings.local.json`, warn on any `permissions.ask`
   entries, and suggest they be removed or converted to `allow` for
   the tools the user wants ClaudeDeck to fully manage.

6. **Add the "exactly-one-pending fallback" to `currentPending()`**
   in `plugin/src/plugin.ts:89-94` so a press with no focused session
   but exactly one outstanding pending resolves that pending. Add a
   test case in the permission test suite.

No action needed on the daemon's response body (`hookDispatch.ts:26-37`)
or the HTTP timeout logic (`server.ts:208-248`) — both verified
correct.

---

## What NOT to do

- Do not reduce the 590 s cap. The comment at `server.ts:17-27`
  explains why earlier shorter values broke.
- Do not change the hook response body shape. It matches the v2.1.116
  `hookSpecificOutput` schema.
- Do not add a `permissionDecision: "ask"` on timeout — the current
  empty `{received: true}` is deliberate (see `server.ts:223-227`).
  Returning `"ask"` would force a terminal prompt on every missed
  press.
- **Do not switch to PTY keystroke injection** (AgentDeck's approach
  for Claude Code). It would sidestep suspect C but breaks the
  multihost / remote-approver ambition. See "Alternative architecture
  considered" section above for the full trade-off analysis.
