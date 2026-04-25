# Option X-A — phased migration plan

**Goal:** End up with AgentDeck-style architecture (per-session bridge +
monitor) where Stream Deck YES press writes `1\r` directly to Claude's
PTY. Ship in phases so Nick gets a working end-to-end solution after
phase 1, not after the whole migration.

**Non-negotiable from Nick:** Each phase must leave the system in a
working state. He's been blocked on this feature; plan must prioritise
"functionality works" over architectural purity per phase.

## Current baseline (post X-1)

- Global daemon at `:9127` — owns hooks, state store, WS for plugin,
  plan usage poller.
- `claudedeck claude` wraps claude in PTY (X-1, just merged). But PTY
  wrap is currently a no-op — nothing reads or writes keystrokes to
  that PTY yet.
- Stream Deck plugin talks to global daemon via WS.
- HTTP hooks use `type: "http"` pointing to global daemon.
- Gating: daemon holds PreToolUse response up to 590 s waiting for
  Stream Deck press. Works except when Claude falls through to its
  own y/n terminal prompt faster than user can react.

## Target architecture (after full migration)

```
[Ghostty] user runs `claudedeck claude`
            │
            ├── spawns per-session bridge (new: ephemeral process, random port)
            │     │
            │     ├── owns the PTY running `claude`
            │     ├── HTTP hook endpoint at its own port (temp settings file
            │     │   makes claude POST hooks here, not to global daemon)
            │     ├── WS endpoint for monitor to subscribe
            │     └── writes `1\r` / `2\r` / `3\r` directly to own PTY
            │         when receiving keystroke command
            │
            └── (claude process, wrapped in that bridge's PTY)

[Monitor] = renamed `claudedeck-daemon` (launchd-started)
            │
            ├── discovers per-session bridges (registry file + mDNS later)
            ├── plugin connects here (single WS endpoint, unchanged from today)
            ├── aggregates state across all bridges for plugin display
            ├── routes plugin's permission:respond to correct bridge
            └── owns cross-session concerns: plan usage poller, etc.

[Plugin] connects only to Monitor WS (no change)
         Monitor proxies permission:respond → session bridge → PTY write
```

## Phases

### Phase 1 — Per-session bridge with direct hook + PTY (SMALLEST WORKING)

**Scope**:
- `claudedeck claude` starts a per-session bridge (HTTP + WS) on a
  random port **before** spawning claude.
- Generates a per-session settings file with hook URL pointing at that
  random port. Passes to claude via `--settings /tmp/xxx.json`.
- Bridge handles PreToolUse: broadcasts `permission:pending` over
  its WS. When plugin sends `permission:respond`, writes `1\r` /
  `2\r` / `3\r` directly to local PTY. HTTP hook returns
  fire-and-forget `{received:true}` immediately (no held response).
- Plugin: connects to **both** monitor WS (existing) AND each
  per-session bridge WS (new). Permission events come from bridge.
- Monitor (renamed global daemon): still handles plan usage, plugin
  convenience. Keeps existing HTTP hook endpoint for backward compat
  with non-PTY `claude` invocations (held-response fallback).

**After phase 1**:
- `claudedeck claude` workflow: press Stream Deck YES → PTY write →
  Claude proceeds. No terminal y/n race. **Working end-to-end.**
- Old `claude` workflow: still works via held-response path. Nothing
  breaks.

**Effort:** ~3–4 h. This is the one that delivers the new UX.

### Phase 2 — Session registry for multi-session discovery

**Scope**:
- Per-session bridge writes `{pid, port, cwd, startedAt, claudeSession}`
  to `~/.claudedeck/sessions/<pid>.json` on startup.
- Unlinks on exit.
- Plugin can discover all active bridges by reading the dir + ws-
  connecting to each.
- Monitor watches the dir for add/remove (fs.watch) and keeps its
  active-bridges list in sync.

**After phase 2**:
- Open 3 `claudedeck claude` sessions in Ghostty tabs → Stream Deck
  sees all 3 → slot display matches.
- Plugin doesn't need manual reconnect on new sessions.

**Effort:** ~1–2 h. Pure add-on; doesn't disturb phase 1's working path.

### Phase 3 — Monitor as plugin's single WS endpoint (aggregator)

**Scope**:
- Plugin connects only to monitor (as today).
- Monitor proxies session events from per-session bridges to the
  plugin's WS.
- Monitor routes plugin's `permission:respond` to the right session
  bridge.
- Removes plugin's direct connection to per-session bridges (added in
  phase 1). Simplifies plugin.

**After phase 3**:
- Plugin is architecturally clean: one WS, monitor handles routing.
- Session bridges are opaque to plugin.

**Effort:** ~2–3 h. Not urgent; phase 1 already works end-to-end.

### Phase 4 — Remove the legacy held-response hook path

**Scope**:
- Remove `handlePreToolUse` held-response code from monitor.
- If user runs plain `claude` (no bridge), hook POSTs to monitor →
  monitor returns `{received:true}` → Claude falls through to
  terminal prompt. Stream Deck observes but can't gate.
- Removes a lot of code + timeout plumbing.

**After phase 4**:
- One code path. `claudedeck claude` is the only supported gating
  workflow. Plain `claude` still works, just without Stream Deck
  gating.

**Effort:** ~1 h cleanup.

### Phase 5 — Layout + docs

**Scope**:
- Reduce session slots 10 → 5 if Nick confirms
- Optional multi-page layout with Prev/Next nav
- README + CLAUDE.md rewrite around `claudedeck claude` workflow
- Deprecation note for direct `claude` invocation (Stream Deck no
  longer gates it; use for observation)

**Effort:** ~1–2 h.

### Phase 6 — Jump to Ghostty tab on slot press (Case A: local Mac only)

**Goal**: User in Chrome / Slack / anywhere — Stream Deck slot lights
up "permission pending on session X", press it → Ghostty activates AND
the right tab is in focus. Zero keyboard ⌘-Tab hunt.

**Scope is LOCAL ONLY.** Remote-SSH'd Claude (Case B) is deferred to a
future phase — see `docs/2026-04-21-jump-to-tab-feasibility.md` §Case B
for the autossh path when Nick wants it.

**Verified constraint** (per `docs/2026-04-21-jump-to-tab-feasibility.md`):
Ghostty nightly at commit `880a599d6` has **no** `GHOSTTY_SURFACE_ID`
env var, no `ghostty://` URL scheme. The present-surface RFC #10603
is unmerged. AppleScript over the 1.3 dictionary is the only viable
focus mechanism today. Pin Ghostty version in CLAUDE.md.

#### 6.0 — Spike findings (2026-04-25): pivot to PID matching

OSC 2 title-tagging is **not the path**. Investigation found:

1. **OMZ termsupport.zsh is loaded via zinit** in Nick's `~/.zshrc`
   (`zinit snippet OMZ::lib/termsupport.zsh`), which installs precmd
   and preexec hooks that overwrite OSC 2 every prompt redraw on
   `xterm-ghostty`.
2. **Claude Code itself sets the title** to its session indicator
   (e.g. `⠂ claudedeck-phase-0-scaffold`), so even after the outer
   zsh is suspended, our marker would be overwritten by Claude.

**But the AS dictionary is richer than expected.** A Ghostty tab's
`focused terminal` exposes:

```
tty:/dev/ttys001
id:B92D49D9-1735-4A22-9CDD-752DCB6B4ED9     ← Ghostty surface UUID
name:nickboy@MacBookPro:~/...                ← (clobbered title)
class:terminal
pid:1093                                     ← controlling shell PID
working directory:/Users/nickboy/...
```

That `pid` is exactly what we need. **Match by process tree, not by
title:** ptyRunner records its own PID and its shell-ancestor PID at
startup; daemon enumerates Ghostty terminals, picks the one whose
`pid` equals (or is an ancestor of) ptyRunner's PID. Reliable and
race-free regardless of which TUI sets the title.

#### 6.1 — Capture shell PID + write to registry

In `cli/src/ptyRunner.cjs` startup:

1. Walk own ancestor chain via `/bin/ps -o ppid=,comm= -p <pid>` until
   the comm matches the shell binary (zsh / bash / fish) — that PID is
   the one Ghostty's AS dictionary reports.
2. Capture in registry alongside `pid, cwd`:
   ```json
   {
     "pid": 56789,
     "shellPid": 1093,
     "cwd": "/Users/nickboy/workspace/claudedeck",
     "claudeSessionId": "abc..."
   }
   ```

Phase 2 already plans the registry; phase 6 just adds the `shellPid`
field.

#### 6.2 — Daemon AppleScript focus path

Add `daemon/src/ghosttyFocus.ts`:

```ts
import { spawn } from "node:child_process";

export function focusGhosttyTab(shellPid: number): void {
  const script = `
    tell application "Ghostty"
      activate
      repeat with w in windows
        repeat with t in tabs of w
          if pid of (focused terminal of t) is ${shellPid} then
            set selected of t to true
            return
          end if
        end repeat
      end repeat
    end tell
  `;
  spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" });
}
```

If no matching tab is found (terminal closed, etc.), the activate step
already succeeded so user lands on Ghostty foreground; that's the
graceful fallback.

#### 6.3 — Wire into plugin slot press

- Add `session:jump` to `WsCommand` (distinct from `session:focus`).
- Plugin's `SessionSlotAction.onKeyDown` sends both:
  - `session:focus` (existing — internal plugin state).
  - `session:jump` (new — daemon side-effect).
- Daemon `handleCommand` for `session:jump`:
  - Look up session_id in registry → `shellPid`.
  - Call `focusGhosttyTab(shellPid)`.
  - Always succeeds at the activate step; tab match is best-effort.

#### 6.4 — Disambiguation by process tree, not by cwd

Two `claudedeck claude` in the same repo no longer collide because the
shellPid uniquely identifies the Ghostty tab.

**Dependencies:** Phase 2's session registry (need persistent metadata
to look up marker by session_id when plugin sends `session:jump`).

**Confidence**: 80% **after** 6.0 confirms title persistence. Drops to
~60% if we end up needing the prompt-redraw mitigation; still
shippable. Ultimate fallback (just `activate Ghostty`, no tab match)
is 100% — even worst case we deliver some value.

**Effort**: 2 h implementation + 30 min testing (multiple Ghostty
windows, tabs in different spaces, Ghostty not running). Spike is done.

**Confidence: ~90%** — PID matching is more reliable than the OSC
approach we'd originally planned. AppleScript dictionary already
verified to expose `pid` per terminal.

**What NOT to do in this phase:**
- No OSC 2 / OSC 1 title-tagging — gets clobbered by OMZ + Claude.
- No `$GHOSTTY_*` env var dependency — they don't exist on Nick's build.
- No yabai / aerospace path — adds dependency for marginal gain.
- No `ghostty://` URL scheme — RFC unmerged.
- No remote / SSH support — that's a separate phase, see Case B.

## Risks and tradeoffs

- **Phase 1 has dual code paths** (per-session bridge AND global
  daemon held-response). For a short window the daemon HTTP hook
  endpoint runs both modes. Acceptable — clearly separable by whether
  the hook payload's session_id matches a registered bridge.

- **Plugin connects to multiple WS in phase 1.** Adds some complexity.
  Phase 3 cleans it up.

- **Port collision** if two `claudedeck claude` instances race for the
  same random port. Mitigate: request port 0 from `Bun.serve`, OS
  picks a free port, bridge reports actual port assigned.

- **Settings-file-per-session side effect**: `claude --settings
  /tmp/xxx.json` overrides the user's `~/.claude/settings.local.json`
  for that invocation. We need to carry over the user's existing
  permissions (permissions.allow, etc.) into the generated file.
  Solution: read ~/.claude/settings.local.json, merge our hook entries
  (pointing at our per-session port), write to /tmp, pass to claude.

- **Temp file cleanup**: delete on exit (via Node's signal handlers).
  Stale /tmp files harmless but tidy.

## What lands in this session

Phase 1 only. That's the "get Nick unblocked" milestone.

Phase 2–5 are separate PRs / separate sessions. Each can be picked up
independently when the priorities allow.

## Files phase 1 will touch

- `cli/src/claudedeck.ts` — `runClaude` gets bridge spawn + settings file
- `cli/src/sessionBridge.ts` (NEW) — per-session HTTP + WS server
- `cli/src/sessionSettingsFile.ts` (NEW) — writes temp per-session settings
- `plugin/src/plugin.ts` — multi-WS connection logic
- `plugin/src/bridgeClient.ts` — possibly generalise to handle multiple targets

Monitor (daemon) changes **minimal in phase 1** — it keeps existing HTTP
hook behaviour for backward compat. Phase 3 is when it gets real changes.
