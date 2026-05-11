# ClaudeDeck

[![CI](https://github.com/nickboy/claudedeck/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nickboy/claudedeck/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/nickboy/claudedeck?display_name=tag&sort=semver)](https://github.com/nickboy/claudedeck/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon-black?logo=apple)](#requirements)
[![Bun](https://img.shields.io/badge/Bun-%E2%89%A5%201.3-orange?logo=bun)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript)](tsconfig.json)
[![Tests](https://img.shields.io/badge/tests-357%20passing-brightgreen)](https://github.com/nickboy/claudedeck/actions/workflows/ci.yml)

> Stream Deck MK.2 plugin + Bun background daemon for monitoring Claude
> Code sessions, relaying permission prompts to physical keys, and
> showing Claude Max plan usage. **macOS + Ghostty only**.

![ClaudeDeck on a Stream Deck MK.2 — top row: three live Claude Code sessions with context-window donuts plus two empty slots; middle row: YES / NO / ALWAYS permission keys, Wispr Flow voice trigger, Plan Usage in HTTP 429 error state; bottom row: page-prev, arrow up, ENTER, arrow down, page-next.](docs/images/stream-deck-layout.png)

## Highlights

- 🖥️ **Per-session slot** — live state (idle / thinking / tool use /
  permission pending / done / error) on each Stream Deck key.
- 📊 **Context window donut** — at-a-glance percentage with threshold
  colours so you know when to `/compact`.
- ✅ **Permission gating** — YES / NO / ALWAYS keys round-trip
  through Claude Code's hook chain and the Claude TUI.
- ⤴️ **Jump-to-tab** — slot press foregrounds Ghostty and switches to
  the right tab via AppleScript + System Events.
- 🎙️ **Wispr Flow trigger** — push-to-talk dictation key (delegates
  to Wispr Flow's hands-free hotkey, no keystroke synthesis fight).
- 📈 **Plan usage** — 5h / 7d / extras / weekly buckets in a single
  cyclable donut.
- ↑ ↓ ⏎ **Arrow + Enter keys** — drive Claude Code's option lists
  and submit prompts without touching the keyboard.

## Status

**v0.2.0** — codesign cert persistence, layout overhaul, Plan Usage
donut, SessionStart auto-patch, statusline delegation, Enter key. See
[`RELEASE_NOTES.md`](RELEASE_NOTES.md) for the full changelog.

## Requirements

- macOS (Apple Silicon)
- [Bun](https://bun.sh) ≥ 1.2 — `brew install oven-sh/bun/bun`
- Claude Code CLI
- Stream Deck software ≥ 7.4 *(required only once Phase 2 lands)*
- Elgato Stream Deck MK.2 (15 keys) *(same note)*

## Install

```bash
git clone https://github.com/nickboy/claudedeck.git
cd claudedeck
./install.sh                     # full install incl. auto-start via launchd
# or:
./install.sh --skip-launchctl    # for local dev; you start the daemon yourself
```

The install puts:

- `~/.local/bin/ClaudeDeckDaemon.app/` — daemon as a macOS `.app` bundle
  (binary at `Contents/MacOS/claudedeck-daemon`, Info.plist with stable
  CFBundleIdentifier `com.nickboy.claudedeck.daemon`).
- `~/.local/bin/claudedeck` — the CLI wrapper.
- `~/.claudedeck/` — default TOML config + log directory.
- Claude Code hook entries merged into `~/.claude/settings.local.json`
  (preserves any you already had).
- The LaunchAgent plist pointing at the bundle's Mach-O so launchd auto-
  starts the daemon on login.

Make sure `~/.local/bin` is on your `$PATH`. `claudedeck doctor` runs
at the end of install and prints a green check table when all systems
are go.

### Grant Accessibility (one-time)

The daemon uses macOS System Events to switch Ghostty tabs when you
press a session slot on the Stream Deck. macOS gates this through
**Privacy & Security → Accessibility**.

1. Open **System Settings → Privacy & Security → Accessibility**.
2. Click `+` and add `~/.local/bin/ClaudeDeckDaemon.app` (whole bundle).
3. Toggle it **on**.

You only need to do this **once** *if* you've also created the
self-signed code-signing cert (see below). Without the cert, ad-hoc
codesign pins TCC's csreq to the binary's cdhash, which changes
every rebuild — meaning the Accessibility grant resets each time
you run `./install.sh`.

**One-time fix (highly recommended):** create a self-signed
code-signing cert named `ClaudeDeck Code Signing` in Keychain
Access. Install detects it and uses it instead of ad-hoc, so the
grant survives rebuilds. Full walkthrough:
[`docs/2026-05-10-codesign-tcc-persistence.md`](docs/2026-05-10-codesign-tcc-persistence.md).
Look for `signed-with: ClaudeDeck Code Signing` in the `./install.sh`
output to confirm.

If jump-to-tab silently fails (Ghostty foregrounds but the right tab
doesn't activate), check `~/.claudedeck/daemon.log`:

```bash
grep "accessibility self-test\|osascript:" ~/.claudedeck/daemon.log | tail -5
```

`accessibility self-test: DENIED` or `click error -1719` means
Accessibility wasn't granted to the daemon's bundle path.

## Register plugin with Stream Deck.app

```bash
make plugin && make plugin-link
```

The plugin bundles a `ClaudeDeck.streamDeckProfile` that
pre-arranges all 15 keys (10 × Session Slot, 3 × Permission keys,
Plan Usage, Menu). Stream Deck.app imports it on plugin install;
pick **ClaudeDeck** from the profile dropdown whenever you want the
layout. No auto-switch — your own arrangements stay intact.

## Verify

```bash
claudedeck doctor           # prints a check table
claudedeck test-roundtrip   # POSTs a synthetic hook, asserts WS round-trip
claudedeck status           # GET /health on the live daemon
```

Once at least one **newly-opened** Claude Code session has exchanged
a message, `claudedeck status` will show `sessions >= 1`.

## What the Plan Usage key shows (and what it doesn't)

The Stream Deck "Plan Usage" key shows your **account-level Claude
Max allowances**, fetched from `https://api.anthropic.com/api/oauth/usage`
every 60 seconds:

- `5h session` — current 5-hour rolling bucket usage
- `7d all models` — 7-day rolling bucket usage
- `extra credits` — paid extra-usage credits (if enabled)

Press the key to cycle between the three. Auth is automatic — the
daemon reads the OAuth token Claude Code stored in your macOS Keychain
during `claude login`. If polling fails (token expired, network down),
the key shows `plan / error: <reason>` instead of stale data.

This is **not** the same as the context-window indicator in Claude
Code's status bar. That status bar tracks the **current
conversation's** token fill (per-session, changes every turn).
Plan Usage tracks **the account's allowance buckets** (slow-moving
totals that reset on Anthropic's schedule, not per-conversation).
ClaudeDeck does not currently expose context-window usage — track the
[issue](https://github.com/nickboy/claudedeck/issues) if you want it.

## Pause / resume

Sometimes you want ClaudeDeck out of the picture without going
through a full `make uninstall` — debugging an unrelated AppleEvent
issue, isolating a misbehaving Claude Code hook, or just turning the
plugin off for a stretch. Two scripts are provided:

```bash
make disable   # stop daemon + park LaunchAgent plist as .disabled
make enable    # restore the plist and reload launchd
```

`disable` only touches three things:

1. `launchctl unload` on the LaunchAgent (stops the running daemon).
2. SIGKILL any orphaned `claudedeck-daemon` (KeepAlive sometimes
   races the unload).
3. Renames `~/Library/LaunchAgents/com.nickboy.claudedeck.plist` to
   `…claudedeck.plist.disabled` so launchd will not relaunch it on
   next login.

It does **not** delete `~/.local/bin/claudedeck-daemon`, your
`~/.claudedeck/` config, or the Claude Code hooks in
`settings.local.json`. `enable` is the strict inverse. If you've
already run `make uninstall` you'll need `./install.sh` to put
things back, not `make enable` — see [`scripts/enable.sh`](scripts/enable.sh).

> **Known limitation:** Claude Code reads `settings.local.json` once at
> session start. Sessions that were already running before you ran
> `install.sh` will not route their hooks through the daemon — open a
> fresh `claude` session in Ghostty to see tracking work. Details in
> [`docs/deferred.md`](docs/deferred.md) §5.

## Voice dictation (Wispr Flow integration)

ClaudeDeck ships a **Wispr Flow** key that opens Wispr Flow's
hands-free dictation. Wispr handles the speech-to-text; ClaudeDeck
just sends the start-trigger.

### How it works (no hotkey needed)

Press the Wispr Flow key → daemon spawns
`open -g wispr-flow://start-hands-free` → Wispr Flow's deeplink
handler invokes the same internal function as the global hotkey.
Dictation starts in whatever app currently has focus. No keystroke
synthesis, no Accessibility grant, no Wispr Flow shortcut
configuration.

The `-g` flag is critical: it tells `open` to stay in the
background. Without it, Wispr Flow would jump to the foreground
and steal focus from your editor / terminal, and the transcribed
text would land in Wispr Flow's own window instead.

The `wispr-flow://` URL scheme is declared in Wispr Flow's
`Info.plist` and dispatches via the same state-machine path as the
hotkey listener (see `docs/2026-05-09-wispr-flow-hotkey-research.md`
for the deep dive). It's currently undocumented but stable —
Wispr Flow even emits dedicated analytics events
(`DeeplinkStartHandsFree`) confirming the handler is intentional.

### Setup (one-time)

1. Install + launch Wispr Flow (App Store or `brew install --cask wispr-flow`).
2. Drag the **Wispr Flow** action onto a key in the Stream Deck app
   (under the **Developer Tools** category — that's where ClaudeDeck
   actions live).
3. Press it. Speak. Done.

You can keep your usual Wispr Flow keyboard shortcut (default `Fn`)
for direct use — the Stream Deck path is independent.

### Stopping dictation

Three options once you're done:

- Stay silent — Wispr Flow auto-stops on detected silence.
- Press **Esc** — cancels dictation in most Wispr Flow versions.
- Press your usual Wispr Flow keyboard shortcut a second time
  (it toggles).

### Diagnostic

`tail -f ~/.claudedeck/daemon.log` while pressing the key. Successful
press logs:

```
ws-cmd wispr-flow:trigger
```

If Wispr Flow isn't running, `open` will launch it first (cold start
~1–2 s) and pass the URL to its `application(_:open:)` — so the first
press cold-starts; subsequent presses are instant. Add Wispr Flow to
your macOS Login Items if you'd rather skip the cold start.

If `open` itself errors (e.g. Wispr Flow not installed), the daemon
log shows `open stderr: …` with the macOS error. The most common cause
is `wispr-flow://` URL scheme not registered, which means Wispr Flow
isn't installed at all — install it via App Store or Homebrew.

## Dev workflow

```bash
make dev            # daemon in foreground
make test           # bun test (121 tests at Phase 1.5)
make doctor         # health check
make roundtrip      # end-to-end smoke
make install-dev    # install without launchd auto-start
make disable        # stop daemon + park plist (no uninstall)
make enable         # restore from disable
make uninstall      # clean everything
```

## Layout

- `daemon/` — Bun HTTP + WebSocket server. Compiles to a single macOS
  binary via `bun build --compile`.
- `cli/` — `claudedeck` user-facing commands (`install`, `setup`,
  `doctor`, `test-roundtrip`, `claude`, `status`, `logs`).
- `hooks/` — Claude Code `settings.local.json` merger + LaunchAgent
  plist builder (pure functions, both fully tested).
- `plugin/` — Stream Deck plugin (Phase 2, not yet).
- `scripts/` — operator helpers (`disable.sh`, `enable.sh`) for
  pausing the LaunchAgent without a full uninstall.
- `docs/plans/` — phase-by-phase execution plans.
- `docs/deferred.md` — scope reductions with reconsider triggers.
- `docs/ci.md` — CI + branch protection / ruleset config.

## License

MIT. See [`LICENSE`](LICENSE). Third-party attributions in
[`NOTICE.md`](NOTICE.md).
