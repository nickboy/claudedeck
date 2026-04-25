# 2026-04-23 — status + remaining plan

End-of-session snapshot so tomorrow's work can pick up cleanly. The
last merged PR is **#39 — X-A phase 1 complete** (PTY keystroke via
Node runtime). Verified working live: Stream Deck YES press selects
the y/n prompt's option 1 cleanly, no double-fire.

## What's working today

- **`claudedeck claude`** wraps claude in a PTY (via Node subprocess
  — bun + node-pty is broken, verified).
- **Hook is fire-and-forget**. Every PreToolUse returns `{received:
  true}` immediately. Claude shows its own y/n prompt for non-allow-
  listed tools.
- **Stream Deck YES writes `1\r`** into the matching pty-holder's
  claude stdin. Equivalent to user typing 1 + Enter. Stream Deck NO
  writes `3\r`.
- **Matching**: daemon routes keystroke to the pty-holder whose cwd
  matches the focused session's cwd. If two `claudedeck claude`
  share a cwd, both get the keystroke (rare enough to defer).
- **Plain `claude` still works** — Stream Deck becomes observational
  only, user presses keyboard for y/n.

## Required user workflow

```bash
# one-time: ~/.zshrc
alias claude='claudedeck claude'
```

Every new claude session goes through the wrapper. Old sessions
(started before the alias) don't — they're in observe-only mode
until restarted.

## Known limitations

- **Existing sessions started with plain `claude`** can't be
  retrofitted — no pty-holder registered. User must keyboard `1`.
  Restart under `claudedeck claude` to get Stream Deck keystroke
  injection.
- **Multi-session in same cwd**: daemon writes keystroke to all
  matching pty-holders. Not a bug today (rare), but phase 2's
  session registry will fix it deterministically.
- **Stream Deck ALWAYS key**: still sends decision="allow", same
  as YES — both write `1\r`. Claude's option 2 ("Yes, allow future
  from this project") isn't reachable. Needs a new `kind` field
  on the WS command (plugin side) and mapping to `2\r` in daemon.
  Phase 2 scope.
- **Daemon restart drops all pty-holders**. They reconnect via
  existing reconnect logic in ptyRunner.cjs's WS client? Actually
  that isn't implemented yet — ptyRunner opens once, doesn't retry.
  If daemon bounces, pty-holder registration is lost until the
  user restarts `claudedeck claude`. Phase 2 polish.

## X-A phases remaining

From `docs/2026-04-22-option-x-a-plan.md`:

### Phase 2 — Session registry + ALWAYS keystroke

1. `cli/src/ptyRunner.cjs` writes `{pid, port, cwd, claudeSessionId}`
   to `~/.claudedeck/sessions/<pid>.json` on startup, unlinks on exit.
2. Daemon watches that dir (fs.watch) to track active pty-holders.
3. Distinguish YES vs ALWAYS in `permission:respond` WS command:
   - Add optional `kind: "yes" | "no" | "always"` field
   - Plugin populates it from which Row 2 key was pressed
   - Daemon maps: yes → `1\r`, always → `2\r`, no → `3\r`
4. Add reconnect logic in ptyRunner's WS client (exponential backoff,
   re-sends `pty-holder:register` on reconnect).

Est: 2–3 h. Makes the system robust across daemon bounces and lets
the ALWAYS key actually mean "allow future" (adds tool to Claude's
own allow list).

### Phase 3 — Monitor aggregator

1. Plugin connects only to monitor (unchanged).
2. Monitor discovers per-session bridges via the registry from
   phase 2.
3. Monitor proxies session events from per-session bridges → plugin.
4. Monitor routes plugin's `permission:respond` → correct bridge.

Not urgent — phase 1 already works end-to-end for a single session.
Becomes important when running 3+ claude sessions concurrently and
wanting clean per-session state in the plugin UI.

Est: 2–3 h.

### Phase 4 — Decommission the held-hook code path

Already done implicitly in phase 1's last commit (e9a1d93): hold-hook
is gone, `handlePreToolUse` deleted, `permissionTimeoutMs` removed.
This phase is closed.

### Phase 5 — Docs + layout

1. CLAUDE.md rewrite: `claudedeck claude` as the recommended
   workflow, plain `claude` as observation-only fallback.
2. README update: install flow, bash alias setup, screenshots.
3. Optional: layout change — 5 session slots (not 10), Row 1 free
   for user's own actions, Row 2 unchanged.

Est: 1–2 h.

### Phase 6 — Jump to Ghostty tab on slot press (LOCAL Mac only)

Cross-reference: full design in `docs/2026-04-22-option-x-a-plan.md`
phase 6 + research in `docs/2026-04-21-jump-to-tab-feasibility.md`.

When Nick's in Chrome (or any app) and a slot lights up "permission
pending", pressing that Row 0 slot should:

1. `osascript -e 'tell application "Ghostty" to activate'` (works from
   any app — 100% reliable).
2. AppleScript walks Ghostty's tabs and selects the one whose terminal
   `pid` matches the session's recorded shell-PID.

**Scope is local Mac only.** Remote-SSH'd Claude (work laptop case) is
deferred to phase 7.

#### Spike done (2026-04-25): pivoted from OSC 2 to PID matching

Findings:
- Nick's `~/.zshrc` loads `OMZ::lib/termsupport.zsh` via zinit, which
  installs precmd/preexec hooks that overwrite OSC 2 every prompt.
- Claude itself sets the title to its session indicator (e.g.
  `⠂ <name>`), so even after zsh suspends, our marker would still get
  overwritten.
- **Better path discovered**: Ghostty's AppleScript dictionary exposes
  `pid` on each tab's `focused terminal`. That PID is the controlling
  shell. Walk the process tree from ptyRunner's PID up to its shell
  ancestor, store that in the registry, match against AS-reported PIDs
  on each `session:jump`.

Confidence: **~90%** with PID matching (vs ~50–60% under OSC
clobber-mitigation paths).

#### Implementation steps

1. `ptyRunner.cjs` walks `/bin/ps -o ppid=,comm= -p <pid>` upward at
   startup until comm matches a shell binary (`zsh`/`bash`/`fish`),
   records that as `shellPid`.
2. Phase 2's registry entry adds `shellPid: number` field alongside
   `pid, cwd, claudeSessionId`.
3. New `daemon/src/ghosttyFocus.ts` runs `osascript`:
   ```applescript
   tell application "Ghostty"
     activate
     repeat with w in windows
       repeat with t in tabs of w
         if pid of (focused terminal of t) is <shellPid> then
           set selected of t to true
           return
         end if
       end repeat
     end repeat
   end tell
   ```
4. New `session:jump` WsCommand (separate from `session:focus`).
5. Plugin's `SessionSlotAction.onKeyDown` sends both.

Depends on phase 2 (registry).

#### Pin Ghostty version

Ghostty 1.3 AppleScript dictionary is "preview" — 1.4 is expected to
break. CLAUDE.md needs a "tested with Ghostty `<commit>`" note before
phase 6 ships, so we know when to re-spike.

Est: 2 h implementation + 30 min testing.

Value prop: deep in Chrome / Slack / a PDF, Stream Deck becomes a
single-press "come handle this" — no ⌘-Tab hunt.

### Phase 7 — Remote SSH support (DEFERRED)

Out of scope for now. Captured here so we don't lose it: when Nick is
on his work laptop SSH'd into a remote box where Claude actually runs,
the approval transport breaks (remote `127.0.0.1:9127` ≠ local
daemon). Solution sketch in
`docs/2026-04-21-jump-to-tab-feasibility.md` §Case B — autossh
reverse-forward + `claudedeck doctor remote` subcommand. Tab focus
side actually works for free over SSH because OSC 2 is in-band.

Est: 4–6 h when Nick wants it.

### Out of band — macOS notification on pending

Small UX win: when `permission:pending` fires and the user has
multiple Ghostty tabs, they may miss the Stream Deck visual update.
Firing a macOS notification (`osascript -e 'display notification
"Claude waiting on approval (Bash)"'`) would grab attention. 30 min
if kept simple.

## Where to start tomorrow

The highest-leverage follow-up is **Phase 2's "ALWAYS key sends `2\r`"**.
Nick already has a working single-press YES flow; making ALWAYS
behave distinctly means "add to project allowlist forever" can be
triggered without keyboard either. Small change with a clear win.

Branch to create: `feat/x-a-phase-2-always-keystroke`. Files to
touch:

- `plugin/src/actions/permission.ts` — add `kind` to the WsCommand
  shape (or put it on permission:respond).
- `plugin/src/plugin.ts` — `PermissionAction.onKeyDown` sends `kind`
  alongside decision.
- `daemon/src/types.ts` — extend `WsCommand.permission:respond` with
  optional `kind` field.
- `daemon/src/server.ts` `routePtyWrite` — map `kind: "always"` →
  `2\r`, deny → `3\r`, yes/default → `1\r`.

Phase 2's other piece (session registry) is optional for that first
PR. Could land separately. Note: phase 6 (jump-to-Ghostty-tab) needs
the registry, so doing phase 2 registry early unblocks phase 6.

## Status of branches + PRs

- `main` at \`e9a1d93 fix: drop hold-hook path, rely solely on PTY keystroke\`
- All open PRs merged today. Tree clean.
- `~/.local/bin/claudedeck` — bash wrapper, runs against source tree.
- `~/.local/bin/claudedeck-daemon` — compiled binary, launchd-managed.
- `daemon/src/server.ts` — no held-hook, no `handlePreToolUse`, no
  `permissionTimeoutMs`. Clean fire-and-forget + pty-write routing.
- `cli/src/ptyRunner.cjs` — Node CJS PTY runner, WS client registered
  as pty-holder.
