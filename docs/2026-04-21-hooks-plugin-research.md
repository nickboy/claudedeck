# 2026-04-21 — Claude Code hooks + Stream Deck plugin research

Research dump answering 8 questions about Claude Code v2.1.116 hook
behavior and Elgato Stream Deck SDK 2.1.0 plugin lifecycle, in the
context of the ClaudeDeck daemon/plugin architecture (PreToolUse hook
→ HTTP daemon → plugin WebSocket → physical key → decision back to
Claude).

Each answer includes a confidence tag: **documented** (quoted from
official docs), **inferred** (derived from docs but not explicitly
stated), or **observed/community** (GitHub issue, forum post, or
project note).

Priority order per Nick: Q1, Q2, Q4, Q5 first; Q3, Q6, Q7, Q8 after.

---

## Q1 — Does a late hook response still get honored? (inferred)

**Scenario:** `PreToolUse` hook subprocess blocks for 30 s, then flushes
`{"hookSpecificOutput":{"permissionDecision":"allow"}}` to stdout and
exits 0.

**Answer:** Official docs do not explicitly cover late responses.
Derived behavior:

- Claude Code reads hook stdout **only after the subprocess exits**
  (see Q3). So the 30 s delay does not itself disqualify the response.
- Default command-hook timeout is **600 seconds (10 min)**, overridable
  via the `timeout` field in the hook config. 30 s is well inside that
  window, so the hook should not be killed.
- Whether the late `"allow"` overrides a terminal y/n prompt that
  Claude already rendered is **undefined**. If Claude's decision loop
  has already handed control to the interactive prompt, a subsequent
  JSON decision from the hook appears to be ignored.
- There is **no documented grace period separate from the `timeout`
  field**.

**Practical implication for ClaudeDeck:** The daemon's self-imposed
5 s / 590 s caps are not needed for Claude Code's sake. As long as the
hook exits within the hook's `timeout` (default 600 s), Claude will
wait. The real question is whether Claude has already shown the
terminal prompt by the time the response arrives — which we haven't
tested deterministically.

Source: [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
> "Hook timeout defaults vary by hook type... Command | 600 seconds |
> Yes, via `timeout` field" and "When a hook exceeds its timeout,
> Claude Code cancels it and treats it as a non-blocking error."

---

## Q2 — What exactly triggers the terminal y/n prompt? (documented)

**Key finding:** A hook returning `permissionDecision: "allow"` does
**NOT** unconditionally bypass the terminal prompt. Static permission
rules still apply:

> "Hook decisions do not bypass permission rules. Deny and ask rules
> are evaluated regardless of what a PreToolUse hook returns, so a
> matching deny rule blocks the call and a matching ask rule still
> prompts even when the hook returned `allow` or `ask`. This preserves
> the deny-first precedence."

**Decision matrix for the interactive prompt:**

| Situation | Prompt appears? |
| --- | --- |
| Tool matches `deny` rule | Never (blocked outright) |
| Tool matches `ask` rule | Always, regardless of hook output |
| Tool matches `allow` rule, no hook decision | No |
| Tool not on allow list, hook returns `"allow"`, no matching ask/deny | No |
| Tool not on allow list, hook returns `{"received":true}` (no `hookSpecificOutput`) | Falls through to normal permission rules — usually prompts |
| Tool not on allow list, hook exits 0 with empty stdout | Same as above |
| Multiple hooks match, different decisions | Most restrictive wins |

**Practical implication for ClaudeDeck:** If any tool we want the
Stream Deck to approve is matched by an `ask` rule in
`settings.local.json`, the y/n prompt appears no matter what the
daemon returns. Verify none of the target tools (`Bash`, `Edit`, etc.)
have an `ask` rule before blaming the hook path.

Source: [Claude Code permissions](https://code.claude.com/docs/en/permissions),
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks)

---

## Q4 — Best debug logging for hook lifecycle (partial — documented)

**Flags and log paths:**

- `claude --debug hooks` — per-event log showing which matchers were
  checked, hook exit code, and hook output.
- `claude --debug` — all events (verbose).
- `claude --debug mcp` — useful if MCP tools are involved.
- `claude --debug-file /tmp/claude.log` — redirect debug log to a
  specific file.
- In-session: `/debug` toggles logging and prints the log path.
- Default macOS log location: typically `~/Library/Logs/Claude/`.

**What `--debug hooks` gives you:**

- Hook command spawned (matcher, event type).
- Exit code.
- First line of stderr on failure.
- Some indication of stdout parsing success/failure.

**What it does NOT give you (no public flag):**

- The full JSON body Claude parsed from stdout.
- How Claude extracted `permissionDecision` from the JSON.
- Why Claude fell through to the terminal prompt (allow-rule miss?
  malformed JSON? timeout?).
- Full environment and cwd of the hook subprocess.

To cover the parsing layer, we'd have to log from both sides —
daemon-side (what we sent) and Claude-side (what `--debug hooks` saw)
— and cross-reference.

Source: [Claude Code debug config](https://code.claude.com/docs/en/debug-your-config)
> "Start a session with `claude --debug hooks` and trigger the tool
> call. The debug log records each event, which matchers were checked,
> and the hook's exit code and output."

---

## Q5 — Why does the plugin keep getting restarted? (low confidence — docs sparse)

Elgato does not publicly document SDA's watchdog, heartbeat, or
restart triggers. Circumstantial evidence points to:

1. **Uncaught Node exceptions** (most likely). Node's default
   `uncaughtException` behavior is to exit; SDA detects process death
   and respawns. The plugin should have top-level
   `process.on('uncaughtException', ...)` and
   `process.on('unhandledRejection', ...)` handlers that log and
   survive. If we don't, intermittent errors become silent restarts.

2. **System wake from sleep** (documented). SDA re-emits `onWillAppear`
   for all visible actions and fires a one-time `onSystemDidWakeUp`
   event. Display sleep can therefore look like a "restart".

3. **USB / device reconnection.** Stream Deck hardware flicker or
   reseat triggers a lifecycle reset.

4. **File-change hot-reload during dev.** `npm run watch` restarts on
   bundle change.

**Memory threshold:** not documented.

**Log locations on macOS:**

- SDA application logs: `~/Library/Logs/ElgatoStreamDeck/`.
- Plugin logs via `streamDeck.logger`:
  `com.nickboy.claudedeck.sdPlugin/logs/com.nickboy.claudedeck.0.log`.
- Remote DevTools console (requires
  `defaults write com.elgato.StreamDeck html_remote_debugging_enabled -bool YES`).

**Next diagnostic step:** Before anything else, add
`uncaughtException` + `unhandledRejection` handlers that write to
`~/.claudedeck/plugin.log`, then watch for errors in the 30-second
window before each disconnect.

Sources:
- [Plugin environment](https://docs.elgato.com/streamdeck/sdk/introduction/plugin-environment/)
- [System events](https://docs.elgato.com/streamdeck/sdk/guides/system/)
- [Logging](https://docs.elgato.com/streamdeck/sdk/guides/logging/)

---

## Q3 — When does Claude read hook stdout? (inferred, ~90%)

**Answer:** After the subprocess exits. Not streamed.

Docs don't explicitly state this, but the documented model — "Exit 0 →
Claude parses JSON output from stdout; Exit 2 → stderr is shown to
Claude; any other code → non-blocking error" — is structured around
post-exit reads. All examples in the guide assume the hook runs to
completion before its output is evaluated.

**Practical implication:** Flushing JSON mid-run and then sleeping does
not let Claude act early. The hook must exit for anything to happen.
This matters for any pattern that tries to "decide early, do cleanup
late" — it doesn't work; the whole subprocess lifetime counts.

Source: [Claude Code hooks guide](https://code.claude.com/docs/en/hooks-guide)

---

## Q6 — `willAppear` does not re-fire after `streamdeck restart` (known quirk)

**Status:** Observed in the project (see `CLAUDE.md` Known Limitations).
No public GitHub issue found on `elgatosf/streamdeck`. SDK provides no
programmatic refresh API (`streamDeck.actions.refresh()` does not
exist).

**Apparent root cause:** SDA ties `willAppear` emission to profile-
navigation events, not to plugin reconnection. When the plugin
reconnects but the on-screen profile hasn't changed, SDA skips
re-emission. Toggling the profile off and back on triggers a real
navigation event and fires `willAppear` for every visible context.

**CLI behavior:**

- `streamdeck restart <uuid>` — stop + start, reloads manifest.
- `streamdeck stop <uuid>` — unload only (for edit-without-running).
- `streamdeck link <path>` — initial registration.
- No `streamdeck reload` command exists.
- `npm run watch` hot-reloads via rebuild + restart.

**Workarounds we've considered:**

- Manual profile toggle (current, user-visible).
- Have the plugin query SDA for visible contexts on connect — no SDK
  API for this, so not viable.
- Persist last-known visible contexts to disk on `willDisappear`, then
  on reconnect restore state without waiting for `willAppear` — brittle
  but possible.

Sources:
- [streamdeck restart](https://docs.elgato.com/streamdeck/cli/commands/restart/)
- [streamdeck stop](https://docs.elgato.com/streamdeck/cli/commands/stop/)
- [Actions guide](https://docs.elgato.com/streamdeck/sdk/guides/actions/)

---

## Q7 — Is there a more robust relay pattern? (~85%)

**Key finding: Claude Code supports HTTP hooks natively.** From the
hooks guide:

> "HTTP hooks send the event's JSON input as the POST body. The
> endpoint receives the same JSON that a command hook would receive on
> stdin, and returns results through the HTTP response body using the
> same JSON format."

So instead of `curl | daemon`, the config can be `type: "http"` with a
URL. Benefits:

- No subprocess per hook — Claude POSTs directly.
- Daemon holds HTTP response open up to the hook's `timeout` (default
  600 s), returns JSON when the plugin key is pressed.
- Removes the `curl` lifecycle as a failure mode.
- Removes the artificial 5 s / 590 s cap in the daemon — those exist
  only because we added them, not because Claude requires them.

**Exit-code-only decisions are not sufficient.** Exit codes 0/1/2 can
only express success / non-blocking error / blocking error; they cannot
carry a `deny` reason string or distinguish `allow` from `ask`.
`hookSpecificOutput` JSON remains required for full decision semantics.

**For plugin WS disconnect / race / stale pending issues:** No official
Anthropic guidance. Suggested approach (our engineering decision, not
doc-sourced):

- Daemon maintains an authoritative pending-permission queue with IDs.
- On plugin (re)connect, daemon pushes the full current pending set to
  the plugin, not a one-shot broadcast. Plugin reconciles.
- Plugin key press sends `permission:respond` with the ID; daemon
  correlates and completes the matching HTTP response.
- Idempotency keys on both sides so a double-send doesn't double-decide.

Source: [Claude Code hooks guide](https://code.claude.com/docs/en/hooks-guide)

---

## Q8 — Programmatic hook testing? (~90% confirmed absent)

**Answer:** No. There is no `claude hook test`, `claude --replay`, or
synthetic event injection in the Agent SDK.

- Agent SDK hook callbacks (Python / TypeScript) only fire on real
  events during a real `query()` call.
- `@anthropic-ai/claude-code` has no public test harness for hooks.
- No GitHub issues requesting this feature found.

**Closest end-to-end coverage available:**

- Drive a real `query(prompt="...", options={allowed_tools: [...]})`
  that forces a tool call, then assert on side effects (daemon logs,
  final tool-call outcome).
- Accept that unit-testing the daemon by curling it directly leaves
  Claude's parsing layer uncovered; cover that layer with a small
  number of real-session integration tests instead.

Sources: [Hooks guide](https://code.claude.com/docs/en/hooks-guide),
[Agent SDK](https://code.claude.com/docs/en/agent-sdk) — absence of a
test-injection API across the full reference set.

---

## Recommended next steps (in priority order)

1. **Switch the hook to `type: "http"`** (Q7). Removes the curl
   subprocess, aligns with Claude's native model, and lets us lean on
   the 600 s hook timeout instead of the daemon-side 5 s / 590 s caps.

2. **Add `uncaughtException` and `unhandledRejection` handlers to the
   plugin** (Q5). 30 minutes of work, likely explains most of the
   mystery disconnects. Log to `~/.claudedeck/plugin.log` with
   timestamps.

3. **Audit `settings.local.json` for `ask` rules** on the tools we
   want the Stream Deck to approve (Q2). If `Bash` or `Edit` is on an
   `ask` rule, the hook returning `"allow"` will NOT skip the terminal
   prompt, no matter what we change in the daemon.

4. **Run `claude --debug hooks --debug-file /tmp/claude.log`** for a
   full session (Q4). Cross-reference with daemon logs to confirm
   exit codes and whether our JSON was parsed successfully.

---

## Sources

- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
- [Claude Code hooks guide](https://code.claude.com/docs/en/hooks-guide)
- [Claude Code permissions](https://code.claude.com/docs/en/permissions)
- [Claude Code debug config](https://code.claude.com/docs/en/debug-your-config)
- [Stream Deck plugin environment](https://docs.elgato.com/streamdeck/sdk/introduction/plugin-environment/)
- [Stream Deck system events](https://docs.elgato.com/streamdeck/sdk/guides/system/)
- [Stream Deck logging](https://docs.elgato.com/streamdeck/sdk/guides/logging/)
- [Stream Deck actions guide](https://docs.elgato.com/streamdeck/sdk/guides/actions/)
- [streamdeck CLI: restart](https://docs.elgato.com/streamdeck/cli/commands/restart/)
- [streamdeck CLI: stop](https://docs.elgato.com/streamdeck/cli/commands/stop/)
- [streamdeck CLI: link](https://docs.elgato.com/streamdeck/cli/commands/link/)
