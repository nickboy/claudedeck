# 2026-04-22 — PreToolUse gating behavior + proposed options

**Issue:** Current design has ClaudeDeck gate **every** PreToolUse hook
regardless of whether Claude Code would have auto-allowed it
(allowlist match, `accept-edits` mode, etc). This means the user has
to press the Stream Deck for every tool call even in modes where
Claude would have proceeded automatically.

## Current behavior (post-PR #33)

### Happy path

1. Claude Code fires `PreToolUse` for a tool call.
2. Hook POSTs to `http://127.0.0.1:9127/hooks/PreToolUse` (HTTP hook,
   as of PR #33) with JSON: `{session_id, tool_name, tool_input, cwd}`.
3. Daemon receives the POST.
4. If Stream Deck plugin is connected (`sockets.size > 0`), daemon
   **holds the HTTP response open for up to 590 s** (see
   `daemon/src/server.ts:17-27` for the iteration history).
5. Daemon broadcasts `permission:pending` over WebSocket to the plugin.
6. Plugin updates Stream Deck Row 2 YES/NO/ALL keys with `YES → sid`.
7. User presses Row 2 key.
8. Plugin sends `permission:respond` WS command back.
9. Daemon writes `{"hookSpecificOutput":{"permissionDecision":"allow"}}`
   into the held HTTP response.
10. Claude Code reads the response body, proceeds with the tool.

**This works.** Verified live in `docs/2026-04-21-yes-button-bug.md`.

### The problem

Step 4 holds unconditionally. It does NOT consider:

- Whether the tool matches an `allow` rule in
  `~/.claude/settings.local.json` (Claude would have auto-allowed).
- Whether the user is in `accept-edits` or `bypassPermissions` mode
  (Claude would have auto-accepted edits).
- Whether the tool is fundamentally low-risk (`Read`, `Grep`, `Glob`,
  `Task*`) vs destructive (`Bash`, `Write`, `Edit`).

Why the daemon can't detect permission mode: the `PreToolUse` hook
payload **does NOT include `permission_mode`**. Claude Code's mode
state lives in the session and isn't surfaced to hooks. Only
`session_id`, `tool_name`, `tool_input`, and `cwd` arrive.

Why `allow` rules aren't checked by the daemon: we just don't check
them. Adding that is a non-trivial feature (see Option A below).

### Edge case: Stream Deck unplugged

Scenario: Stream Deck.app is running, ClaudeDeck plugin is loaded and
connected to the daemon via WebSocket, but the **physical MK.2 device
is unplugged** (USB disconnected).

Result: daemon still sees `sockets.size > 0` — the plugin process is
up and has an active WS connection. Daemon holds the hook response
for 590 s waiting for a key press that cannot arrive because no
physical device exists.

**Workarounds today:**

1. Quit Stream Deck.app entirely — plugin process dies, WS
   disconnects, daemon goes to fire-and-forget. Claude proceeds via
   its own allowlist (no Stream Deck gating).
2. `streamdeck stop com.nickboy.claudedeck` — same effect without
   killing SDA.
3. Press the Stream Deck physical key within the 590 s window (after
   plugging back in).

**Proper fix (not yet implemented):** plugin should detect device
presence (via `streamDeck.devices.onDeviceDidDisconnect`) and send
the daemon a "no-device" signal that makes it fall back to
fire-and-forget.

---

## Proposed solutions

Listed in decreasing simplicity.

### Option D — Install hooks only for "dangerous" tools (simplest)

Change `hooks/install.ts` to install PreToolUse hook only for specific
tools: `Bash`, `Write`, `Edit`, `NotebookEdit`. Leave `Read`, `Grep`,
`Glob`, `Task*`, and MCP tools un-hooked. Claude never fires hook for
them → never blocks.

**Effort:** ~30 min.

**Trade-off:** hardcoded list; tools Nick considers safe today may
change. No way to adjust at runtime without re-running `claudedeck
setup`.

### Option A — Daemon checks Claude's own allowlist

Daemon reads `~/.claude/settings.local.json` (and project-local
`.claude/settings.local.json`) on boot + on file change (fsWatch).
For each PreToolUse:

- Parse `permissions.allow` patterns.
- Match `tool_name(tool_input)` against each pattern.
- If match → return `{hookSpecificOutput:{permissionDecision:"allow"}}`
  immediately, no hold, no Stream Deck press needed.
- No match → hold for Stream Deck as today.

Pattern syntax example: `Bash(ls:*)`, `Read(//tmp/**)`.

**Effort:** ~2–3 h. Requires:

1. Allowlist parser that handles `ToolName(pattern)` and glob
   expansion.
2. fsWatch on the two settings files so new rules take effect without
   daemon restart.
3. Unit tests covering pattern edge cases.

**Trade-off:** doesn't help with `accept-edits` / `bypassPermissions`
modes — daemon still gates edits because they're not in the
allowlist (Claude's mode toggle is a different mechanism).

### Option B — Stream Deck Menu key mode toggle

Menu key (key 15) cycles between three daemon behaviors:

| Mode | Slot icon | Behavior |
| --- | --- | --- |
| `GATE` | 漢堡 | Current — hold every PreToolUse |
| `AUTO` | ☆ | Fire-and-forget — no hold, Stream Deck observational only |
| `SMART` | ⚡ | Implements Option A (allowlist match → auto-allow) |

Daemon stores the current mode in memory (or `~/.claudedeck/state.json`
for persistence across restarts). Plugin sends `control:set-mode` WS
command when Menu is pressed. Daemon's `PreToolUse` handler branches
on mode.

**Effort:** ~1–2 h for mode toggle alone (without Option A). ~3–4 h
combined with Option A (i.e. Option C).

**Trade-off:** user must remember to toggle when switching Claude
modes. Forgetting = still blocked.

### Option C — A + B combined (recommended long-term)

Default mode: `SMART`. Menu key can override to `GATE` (strict) or
`AUTO` (permissive).

**Effort:** ~3–4 h total.

---

## Where this sits

Not a bug in the strict sense — current design works as documented.
But the UX is painful in practice because Claude makes dozens of tool
calls per task and gating each one is friction.

Recommendation:

1. **Short-term** (today, if needed): install `uninstall` then
   cherry-pick which hooks to keep. Or run daemon with
   `permissionTimeoutMs: 0` effectively to disable holding (needs code
   change).
2. **Medium-term**: ship Option D in a small PR — cuts 80% of noise
   with 30 min of work. Safety net: still gates Bash/Write/Edit.
3. **Long-term**: ship Option C for full control.

This doc is the source of truth for that decision. Link from
`CLAUDE.md` Known Limitations once one of A–D lands.
