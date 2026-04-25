# 2026-04-21 — Jump-to-Ghostty-tab feature feasibility

**Goal:** When the user presses a Stream Deck key (Yes / No / Always),
the OS should activate Ghostty AND select the specific tab where the
Claude Code session waiting on permission is running. Today it just
shows the green OK on the Stream Deck — the user still has to find
the right Ghostty tab manually.

**Two real-world configurations to support:**

- **Case A — Personal Mac (local Claude).** Stream Deck attached to
  the same Mac that runs Claude Code in Ghostty.
- **Case B — Work laptop (remote Claude over SSH).** Stream Deck
  attached to a Mac that SSHes into a remote box where Claude actually
  runs.

The two cases share the **tab-focus** problem but diverge sharply on
the **approval transport** problem. Document and design must address
both.

---

## Architectural decomposition

The feature splits into two orthogonal channels:

1. **Approval transport** — bidirectional, network-required. Hook on
   the machine running Claude must reach the daemon; daemon must
   write the decision back. Must work for both Case A (trivial) and
   Case B (the hard one).

2. **Tab focus** — one-way, in-band. Daemon (running on the local
   Mac) tells local Ghostty which tab to show. Always done on the
   local Mac. The complication is that the daemon needs *some* stable
   identifier that ties a Claude session to a specific Ghostty tab,
   and that identifier has to make it into the daemon regardless of
   whether Claude is local or remote.

The "best" technical answer for tab focus is the same in both cases.
Approval transport is where the cases diverge.

---

## Case A — Personal Mac (local Claude)

### Approval transport

Already working. Hook on local Mac does
`curl -X POST http://127.0.0.1:9127/hooks/PreToolUse`, daemon on
local Mac receives it. Nothing to change.

### Tab focus — recommended path

**OSC 2 title-tagging + AppleScript scan.** Two layers:

1. **Tagging.** Inject a stable per-session marker into the Ghostty
   tab title via the OSC 2 escape sequence. Either:
   - A wrapper script around `claude` that prints
     `printf '\033]2;CLAUDEDECK:%s\007' "$CLAUDEDECK_SID"` on start,
     OR
   - An `~/.config/claude/start-hook` that does the same on
     SessionStart.

   The Ghostty tab title becomes (roughly) `CLAUDEDECK:abc12345 — fish`.

2. **Focus.** On Stream Deck press, daemon shells:
   ```bash
   osascript -e '
     tell application "Ghostty"
       activate
       repeat with w in windows
         repeat with t in tabs of w
           set termList to terminals of t
           repeat with term in termList
             if name of term contains "CLAUDEDECK:'$SID'" then
               select t
               return
             end if
           end repeat
         end repeat
       end repeat
     end tell'
   ```

**Confidence: ~80%** if the OSC 2 marker survives the shell prompt
(see "known gotchas"). Falls back gracefully — if the marker can't be
found, just `activate Ghostty` and let the user pick the tab.

### Tab focus — fallback path (if you use tmux locally)

If Claude runs inside tmux, the hook subprocess inherits `$TMUX_PANE`
(e.g., `%42`). The PreToolUse hook payload doesn't include this, but
a wrapper or SessionStart hook can stash it for the daemon to pick up
later. On press:

```bash
tmux select-pane -t "$STORED_TMUX_PANE"
osascript -e 'tell application "Ghostty" to activate'
```

`tmux select-pane` switches the tmux client to the right pane; the
Ghostty `activate` brings the window forward. Confidence: **~90%** for
the local-tmux case. More reliable than OSC tagging because pane IDs
are unambiguous, but only useful if user actually runs tmux.

### Confidence summary, Case A

| Path | Confidence | Notes |
|---|---|---|
| OSC 2 + AppleScript scan | 80% | Works regardless of whether tmux is in the picture; small spike needed to verify Starship/p10k don't clobber title |
| tmux pane id + AppleScript activate | 90% | Most reliable; tmux-only |
| Just `activate Ghostty` (no tab select) | 100% | Trivial fallback; user picks tab manually |

---

## Case B — Work laptop (remote Claude over SSH)

This is the hard case. Anthropic has an open issue
([#24365](https://github.com/anthropics/claude-code/issues/24365))
where they note 20+ third-party projects have built variations of
exactly this plumbing because there's no official Claude Code support.

### The structural problem

Claude runs on remote box. Its hook does
`curl -X POST http://127.0.0.1:9127/hooks/PreToolUse`. But
`127.0.0.1` on the remote is the **remote's** loopback — your local
Mac's daemon (where Stream Deck is attached) is unreachable.

Three real architectures exist for this. Each has trade-offs.

### Architecture B1 — SSH reverse port-forward + autossh

**Mechanism.** Local Mac runs the daemon as usual. User wraps `ssh`
to always include reverse forward of port 9127:

```bash
autossh -M 0 \
  -o "ServerAliveInterval 30" \
  -o "ServerAliveCountMax 3" \
  -R 9127:127.0.0.1:9127 \
  user@remote
```

Now `curl http://127.0.0.1:9127/...` on the remote tunnels back to
the local daemon. Hook payload includes `session_id`, daemon
correlates with the Stream Deck press, decision flows back through
the same tunnel.

**Setup burden.** Medium. User has to wrap their ssh invocation
(alias, ssh config, or autossh wrapper). One-time cost.

**Failure modes.**
- Network hiccup → SSH stales → tunnel dead → next hook hangs for
  600 s → terminal y/n fallback. autossh's `ServerAliveInterval` +
  reconnect loop catches most of these but not all.
- If user has Claude session running before they set up the ssh
  forward, that session's hooks won't reach the daemon.
- Port 9127 collision on remote (rare but possible).

**Concrete production reference.** This is the de facto standard
pattern for SSH reverse tunnels.
[autossh docs](https://www.harding.motd.ca/autossh/) describe the
canonical setup. No agent tool ships an auto-setup wrapper, but it's
~3 lines of `~/.ssh/config`.

**Confidence:** ~75%. Works in 80% of cases (stable network); flaky
on cellular / VPN flap.

### Architecture B2 — Tailscale (or any mesh VPN)

**Mechanism.** Daemon on local Mac binds to `0.0.0.0:9127` (or its
tailnet IP) instead of just `127.0.0.1`. Hook on remote does
`curl http://laptop.tailnet:9127/hooks/...` directly. No SSH tunnel
needed.

**Setup burden.** Medium. Requires Tailscale (or WireGuard / Twingate)
already deployed on both machines. Most work laptops at infra-heavy
companies have something like this. ClaudeDeck would need a config
flag like `daemon.bindHost: 0.0.0.0` and the hook installer would
need to write the remote machine's hook config to point at
`http://<local-tailnet-name>:9127` instead of `127.0.0.1`.

**Failure modes.**
- VPN goes down → exact same symptom as SSH tunnel down.
- Daemon binding to 0.0.0.0 expands attack surface — must add some
  auth (token, Tailscale identity, or restrict by source IP).
- Remote hook config needs a different URL than local hook config —
  more state to manage.

**Confidence:** ~85% if Tailscale is already on both machines (most
reliable transport; no per-session setup). Lower if the user has to
introduce Tailscale just for this.

### Architecture B3 — Cloud relay (Omnara-style)

**Mechanism.** A small agent on the remote machine (where Claude
runs) phones home to a cloud service. The local daemon also connects
to the cloud service. Decisions flow through the cloud.

This is what [Omnara](https://omnara.com/) does (YC S25, 2.6K
GitHub stars). They explicitly do NOT use SSH tunneling — they sync
through their own encrypted relay.

**Setup burden.** Lowest (one-click install, web account).

**Failure modes.**
- Cloud service down → no approvals.
- Adds ~100 ms latency per round-trip.
- Vendor dependency. If ClaudeDeck adopted this, you'd be tied to
  Omnara or you'd have to build and operate your own relay.
- Privacy: tool-call metadata flows through a third party.

**Confidence:** ~95% reliability when service is up; but the vendor
trade-off is significant.

**Verdict for ClaudeDeck:** don't build this in v1. Note it as an
option for users who explicitly want it.

### Tab focus — Case B

Same recommended path as Case A: **OSC 2 title-tagging**. This
actually works *better* than you'd expect over SSH because OSC
sequences are part of the in-band byte stream — when Claude (on
remote) writes `\033]2;CLAUDEDECK:abc12345\007` to its stdout, that
escape sequence travels through SSH transparently to your local
Ghostty tab. No tunnel, no out-of-band channel needed for the focus
side.

The tmux fallback gets messier in Case B because `$TMUX_PANE` belongs
to the remote tmux server, and your local Mac has no way to invoke
`tmux select-pane` against it without ssh-ing back to the remote.
Don't bother — for SSH, lean entirely on OSC tagging.

### Confidence summary, Case B

| Architecture | Confidence | Setup burden | Vendor lock-in |
|---|---|---|---|
| SSH reverse forward (autossh) | 75% | Medium | None |
| Tailscale direct | 85% | Medium (requires existing tailnet) | None |
| Cloud relay (Omnara-style) | 95% | Low | Vendor / ongoing service |

For Nick's stated work-laptop use case (SSH into work box from
laptop), **B1 (autossh) is the recommended starting point.** B2
(Tailscale) is a nice upgrade if your work setup already has a mesh
VPN.

---

## Prior-art summary

What's already shipped that solves *parts* of this:

- **VS Code Remote SSH** — tunnels everything through the SSH
  connection. The right model in principle but not directly portable
  because Claude Code's hook protocol is HTTP-based.
  [Docs](https://code.visualstudio.com/docs/remote/ssh).
- **JetBrains Gateway** — same SSH-tunnel model.
- **autossh** — battle-tested wrapper for keeping ssh tunnels up.
  De-facto standard.
- **Omnara** — YC S25, cloud relay for remote Claude approvals.
  Different transport than ClaudeDeck (no Stream Deck), but same
  problem class. They sidestep SSH entirely with cloud sync.
- **Claude Code Channels** (Telegram / Discord / Signal) — async
  message bridge. Per official docs: *"You cannot approve permission
  prompts remotely: the current research preview has no remote
  approval mechanism."* Not viable for this use case.
- **AgentDeck** — explicitly does NOT support SSH'd Claude sessions.
  Daemon assumes local-machine attach.
- **iTerm2 OSC 1337** — rich shell integration that DOES survive
  through SSH (in-band byte stream), but is one-way informational
  only. Can't trigger interactive prompts. Confirms OSC tagging
  approach for ClaudeDeck is sound; doesn't help with approval relay.

What no one has built:

- An official Claude Code "ACP over network" transport
  ([issue #24365](https://github.com/anthropics/claude-code/issues/24365)).
  This would solve Case B cleanly. Anthropic acknowledges the gap
  but has not shipped.
- A Stream Deck plugin that handles SSH'd Claude sessions. ClaudeDeck
  would be first.
- An auto-setup tool for the autossh tunnel (every project leaves
  this to the user).

---

## Known gotchas

### Ghostty version

Nick is on Ghostty nightly at commit
[`880a599d6`](https://github.com/ghostty-org/ghostty/commit/880a599d66c0678c9d1709097b38beb5c0730175)
(2026-04-23, Windows DLL initialization fix). Verified via the
GitHub API: this commit does NOT include the
[present-surface RFC #10603](https://github.com/ghostty-org/ghostty/discussions/10603).
That RFC is still labeled `feedback-requested`, branch
`feature/present-surface` not merged, no `GHOSTTY_SURFACE_ID` env var,
no `ghostty://` URL scheme. So we cannot lean on a native Ghostty
focus API today; AppleScript is the only path.

When Ghostty ships the URL scheme, swap it in — it'll be
significantly cleaner than enumerating tabs in AppleScript.

### Shell prompt clobbering OSC 2

Modern shell prompts (Starship, p10k, oh-my-zsh themes) often set the
window title every prompt redraw. If they overwrite our
`CLAUDEDECK:abc12345` marker, the AppleScript scan finds nothing.

Mitigations to test in the spike:
1. Use `OSC 0` (icon name only) instead of `OSC 2` (title) — some
   prompts only set title. Risk: Ghostty may not surface OSC 0 to
   AppleScript.
2. Append rather than replace — write `OSC 2 ; CLAUDEDECK:sid | <restoftitle> BEL` and re-emit on each prompt via PROMPT_COMMAND / preexec.
3. Use a side-channel: write the session marker to a custom OSC code
   the shell doesn't touch (e.g., `OSC 1337 ; SetUserVar=...` works
   in iTerm2; Ghostty equivalent unknown — needs spike).

The spike must verify which option survives Nick's actual shell
config before we commit to the architecture.

### AppleScript stability across Ghostty versions

The Ghostty AppleScript dictionary was a "preview" in 1.3 with
breaking changes expected in 1.4. Pin Ghostty version in CI; document
the version dependency in CLAUDE.md.

### Privacy / attack surface for Case B B2 (Tailscale direct)

If we open the daemon to non-loopback bindings, we need auth. Even
on a tailnet, you don't want any process on any tailnet node to be
able to fire approvals. Suggested: shared HMAC token in the
daemon config, hook curl reads it from a file with mode 0600.

---

## Recommended path forward

### Phase A (local Mac, ship first)

1. Implement OSC 2 title tagging via a `claude` wrapper script or
   SessionStart hook. Verify it survives Nick's shell prompt.
2. Implement AppleScript tab-find-and-select in the daemon. Run it
   on every Stream Deck press alongside `Ghostty.activate`.
3. Test with two concurrent Claude sessions in two Ghostty tabs.

Estimated time: 2 hours including the title-survival spike.

### Phase B (work laptop / remote Claude)

1. Document the autossh setup in README and the install CLI:
   ```
   ssh -R 9127:127.0.0.1:9127 work-laptop
   ```
2. Add a `claudedeck doctor remote` check that detects SSH-style
   environment (`$SSH_CONNECTION` set, `$CLAUDEDECK_PORT` not
   reachable from local 127.0.0.1) and prints the autossh recipe.
3. Ensure the OSC 2 tagging path also works for remote Claude — should
   work for free since OSC is in-band, but verify with one
   end-to-end test.
4. Consider Tailscale as an opt-in upgrade path. Don't make it
   required.
5. Don't build cloud relay. Document Omnara as an alternative for
   users who want it.

Estimated time: 4-6 hours including the autossh wrapper docs and
doctor check.

---

## Punch list for Claude Code

In order:

1. Spike OSC 2 title-tagging on local Ghostty with Nick's shell
   config. Confirm Starship / current prompt does not clobber. (30
   min.)
2. If OSC 2 survives, add `daemon/src/ghosttyFocus.ts` (or similar)
   that runs the AppleScript tab-scan + select. Wire it into the
   `permission:respond` handler so it fires on every press. (1 hour.)
3. Add a `tools/claude-wrapper.sh` (or update existing install) that
   prints the OSC 2 marker on session start, sourcing the session ID
   from the Claude `session_id` once available. (30 min.)
4. Document autossh recipe in README + add a `claudedeck doctor
   remote` subcommand. (2 hours.)
5. Test end-to-end with `ssh -R 9127:127.0.0.1:9127 work-host` plus
   real Claude session on the work host. (1 hour.)
6. Document the version pin and AppleScript version brittleness in
   CLAUDE.md.

---

## What NOT to do

- Don't wait for Ghostty's `present-surface` URL scheme. Could be
  weeks or months. AppleScript works today.
- Don't build a cloud relay in v1. Users with strong remote needs
  can use Omnara.
- Don't auto-spawn `autossh` from inside ClaudeDeck. Too many ssh-
  config edge cases. Document the wrapper recipe and let the user
  set it up.
- Don't bind the daemon to `0.0.0.0` without auth. If we add
  Tailscale support later, ship HMAC token authentication at the
  same time.
- Don't use cwd alone as the session→tab match key. Multiple Claude
  sessions in the same repo will collide. The OSC marker has to
  carry the actual session_id.
