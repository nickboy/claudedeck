# ClaudeDeck v0.2.0 — layout, voice, context window, plan-usage donut

> Sixteen merged PRs of usability work since v0.1.1. The Stream Deck
> now mirrors a Claude Code session's *internal* state — context-window
> %, jump-to-tab, voice trigger, arrow keys, ENTER — not just hook
> events. Codesigned with a stable identity so the Accessibility
> grant survives `./install.sh` rebuilds.

## Layout overhaul

- **Row 0** — 5 session slots (down from 10). Donut centred on each
  key shows the current Claude Code conversation's context-window %
  fill, threshold-coloured (green <50 %, yellow 50–79 %, red ≥80 %).
- **Row 1** — `YES` / `NO` / `ALWAYS` permission keys, **Wispr Flow**
  voice trigger, **Plan Usage** donut.
- **Row 2** — Stream Deck page-prev / `↑` / `⏎` / `↓` / Stream Deck
  page-next. Arrow keys drive Claude Code's option lists; ENTER
  submits.
- Pre-arranged profile (`plugin/com.nickboy.claudedeck.sdPlugin/ClaudeDeck.streamDeckProfile`)
  ships with the plugin so Stream Deck.app imports it on install. No
  manual drag-and-drop.

## Per-session context window

- New endpoint `POST /context/:sessionId` accepts a Claude Code
  statusline JSON payload (`context_window.used_percentage`,
  `model.display_name`, `cost.total_cost_usd`).
- `cli/src/statusline.sh` forwards the JSON to the daemon and **also
  delegates** visible output to `~/.local/bin/claude-statusline` if
  executable — your custom statusline still renders in Ghostty; only
  the side-channel telemetry is new.
- `StatuslineAutoPatcher` runs on every SessionStart hook so opening
  Claude in *any* project (including non-`~/workspace/*` directories
  like Obsidian vaults) automatically wires its statusline through
  the daemon. Existing user-authored statusline entries are preserved
  by checking for the `claudedeck-statusline` substring.

## Plan Usage donut

- The Plan Usage key now renders the same donut visual as session
  slots — short label at top, big `%` in centre, optional detail
  caption at bottom — instead of plain text.
- Threshold colours identical to session slots so the eye reads both
  as one component family.
- Press cycles 5h-session / 7d-all-models / extra-credits / weekly-
  Claude-Design buckets (PR #50 adds heuristic detection of the
  weekly bucket name from the API response).
- Exponential backoff (2^N capped at 10 min) when the upstream
  `oauth/usage` endpoint returns 429 — no more hammering during
  Anthropic-side rate limits.
- Error state shows `plan / error: <reason>` on the key, not stale
  data.

## Codesign cert (TCC persistence)

- `install.sh` now probes for a self-signed code-signing cert in your
  Keychain named `ClaudeDeck Code Signing`. If present, it signs the
  daemon bundle with that cert instead of ad-hoc. The cert's
  designated requirement pins to the leaf certificate hash, which is
  **stable across rebuilds** — so the macOS Privacy & Security →
  Accessibility grant you set once survives every `./install.sh`.
- Without the cert, ad-hoc signing pins to the binary's cdhash,
  which changes every rebuild and resets the Accessibility grant.
  That was the cause of the "click error -1719 after every install"
  loop.
- Three-minute Keychain Access walkthrough in
  [`docs/2026-05-10-codesign-tcc-persistence.md`](docs/2026-05-10-codesign-tcc-persistence.md).
  Install output prints `signed-with: ClaudeDeck Code Signing` or
  `signed-with: ad-hoc` so you can tell which path you're on.

## Daemon `.app` bundle

- The daemon now installs as a macOS `.app` bundle at
  `~/.local/bin/ClaudeDeckDaemon.app/`, not a flat binary. The
  bundle declares a stable `CFBundleIdentifier =
  com.nickboy.claudedeck.daemon` so TCC keys grants by code identity
  that doesn't churn.
- The LaunchAgent plist points directly at the Mach-O inside the
  bundle (`Contents/MacOS/claudedeck-daemon`), so `launchctl
  bootstrap` + `KeepAlive` work transparently.

## Wispr Flow voice trigger

- New `wispr-flow.trigger` action. Press → daemon spawns `open -g
  wispr-flow://start-hands-free` → Wispr Flow's deeplink handler
  invokes the same internal function as the global hotkey. No
  keystroke synthesis, no Accessibility grant required for the
  trigger itself, no Wispr Flow shortcut configuration.
- The `-g` flag keeps Wispr Flow in the background so focus stays in
  your editor / terminal and dictated text lands in the active app.
- Research that confirmed the deeplink is intentional (not just
  reverse-engineered):
  [`docs/2026-05-09-wispr-flow-hotkey-research.md`](docs/2026-05-09-wispr-flow-hotkey-research.md).

## ENTER key (Row 2 col 3)

- Replaces the Menu placeholder with `arrow:enter` (macOS virtual key
  code 36). Send a prompt to Claude without taking your hand off the
  Stream Deck.

## Jump-to-tab (Phase 6)

- Session slot press now foregrounds Ghostty and switches to the
  Claude tab via `osascript` + System Events `click menu item`
  (resolved by tab title). PID matching links the session to the
  right Ghostty window via the PTY pid captured at `claude` launch.
- Requires Accessibility on `~/.local/bin/ClaudeDeckDaemon.app` —
  see Codesign cert section above for why this only needs to be
  granted once.

## Honest key feedback & error handling

- Permission / arrow / Wispr Flow keys prefix `!` on their title when
  the WebSocket bridge is offline, so a press visibly indicates
  "this won't reach the daemon."
- HTTP hooks (instead of Unix socket) so the install path doesn't
  depend on the daemon being up at hook-fire time.
- Plugin handles `daemon:ready` to clear stale slots from a previous
  daemon process.

## Tests

- **357 tests passing** (was 239 at v0.1.0). Unit tests co-located
  next to source; integration suite under `daemon/test/integration/`.
- All 6 CI jobs green on `macos-latest`: `install`, `typecheck`,
  `lint`, `test-unit`, `test-integration`, `build`.

## Install / upgrade

```bash
git pull origin main
./install.sh
```

The install script:

- Detects existing v0.1.x flat binary at `~/.local/bin/claudedeck-daemon`
  and removes it (the new `.app` bundle replaces it).
- Probes for the `ClaudeDeck Code Signing` cert; uses it if present,
  ad-hoc otherwise.
- Patches every existing `~/workspace/*` project's
  `.claude/settings.local.json` with the statusline forwarder
  (preserving any user-authored entries by substring match).
- Wires up the LaunchAgent so the daemon auto-starts on login.

After upgrading, **open a fresh `claude` session** to pick up the
new statusline + SessionStart hook. Sessions running across the
upgrade keep their pre-upgrade config until restart (see Known
Limitations §1 in [`README.md`](README.md)).

## Known limitations

- **macOS Apple Silicon only.** Intel + Linux + Windows not targeted.
- **Stream Deck MK.2 only.** Plus / Mini / XL / Neo not supported.
- **Ghostty only** for jump-to-tab. Other terminals can install and
  use everything else, but the slot-press won't switch tabs.
- **PreToolUse gating is unconditional.** The daemon can't see
  Claude's `permissionMode`, so every tool call waits for a YES
  press, even ones Claude would auto-allow. Four solution paths
  tracked in [`docs/2026-04-22-gating-behavior.md`](docs/2026-04-22-gating-behavior.md).
- **`ClaudeDeck Code Signing` cert is one-time manual setup.** The
  installer can't create it for you (Keychain Access doesn't expose
  a scriptable path). Without it, ad-hoc signing works fine — you
  just re-grant Accessibility after every rebuild.

## Tag + release

```bash
git tag v0.2.0
git push origin v0.2.0
gh release create v0.2.0 \
  dist/com.nickboy.claudedeck.streamDeckPlugin \
  dist/claudedeck-daemon \
  dist/claudedeck \
  --title "ClaudeDeck v0.2.0" \
  --notes-file RELEASE_NOTES.md
```

---

# ClaudeDeck v0.1.0 — initial release

> First tagged release of ClaudeDeck: a daemon + Stream Deck MK.2
> plugin that tracks Claude Code sessions live, relays `PreToolUse`
> permission prompts to physical keys, and keeps an eye on your
> Claude Max plan usage.

## Highlights

- **Daemon (Bun, single compiled binary)** — HTTP + WebSocket on
  `127.0.0.1:9127` (`POST /hooks/:event`, `GET /health`, `GET /ws`).
  Claude Code hooks flow in via `curl`; WebSocket subscribers get
  real-time state updates.
- **Auto-register sessions** on any observed hook event so
  sessions that started before the daemon still get tracked as
  soon as they do anything.
- **Permission round-trip** — `PreToolUse` blocks until a Stream
  Deck key press or a 30 s timeout (falls back to `ask`).
- **Plan-usage poller** — wired end-to-end with injectable fetcher;
  real claude.ai endpoint adapter is Phase 5.2 follow-up.
- **One-command install** — `./install.sh` compiles both binaries,
  ad-hoc codesigns them, writes hook entries into
  `~/.claude/settings.local.json`, writes the LaunchAgent plist, and
  runs `claudedeck doctor` to confirm everything's green.
- **`claudedeck doctor`** — 7 health checks (binary, daemon, hooks,
  LaunchAgent, Claude CLI, config, cookie). Non-zero exit on any red.
- **`claudedeck test-roundtrip`** — end-to-end CI smoke.
- **Stream Deck plugin (Node.js, Elgato SDK 2.1)** — 7 action UUIDs.

## Numbers

- 239 unit + integration tests, all passing on `macos-latest` CI via
  6-job pipeline.
- Main branch protected with both legacy Branch Protection and the
  newer Ruleset (see `docs/ci.md`). Force push, deletion, and admin
  bypass all disabled.
