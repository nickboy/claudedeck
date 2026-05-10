# ClaudeDeck

Stream Deck MK.2 plugin + Bun background daemon for monitoring Claude
Code sessions, relaying permission prompts to physical keys, and showing
Claude Max plan usage. macOS + Ghostty only.

**Status:** **v0.1.0** — all 7 phases shipped. Full daemon + Stream
Deck MK.2 plugin. See [`RELEASE_NOTES.md`](RELEASE_NOTES.md).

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

You only need to do this **once**. The bundle's CFBundleIdentifier is
stable across rebuilds, so future `make install` / `./install.sh`
runs preserve the grant — no need to re-add every time.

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

ClaudeDeck ships a **Wispr Flow** key that triggers Wispr's hands-free
dictation in whatever app currently has focus (typically the Ghostty
tab where Claude Code is running). Wispr does the speech-to-text;
ClaudeDeck just synthesizes the keystroke that flips Wispr on.

### Why two hotkeys

Wispr Flow's default `Fn` push-to-talk trigger can be pressed by hand,
but macOS's `Fn` is a hardware-level modifier — no software (including
AppleScript) can synthesize it. Wispr Flow exposes **separate hotkey
slots per mode**, so we let the keyboard and the Stream Deck use
different ones:

| Slot | Bind to | Used by |
| --- | --- | --- |
| Push-to-talk | `Fn` (default — leave alone) | Keyboard thumb tap |
| **Hands-free** | **`Ctrl+Option+Space`** | **Stream Deck** |

You keep your muscle memory of "tap Fn while typing"; the Stream Deck
key triggers hands-free toggle (tap to start, tap again to stop) via
`Ctrl+Option+Space`. That combo is pressable on every Mac keyboard
(so Wispr's "record hotkey" UI accepts it without Karabiner-style
remapping) and isn't bound by macOS or common editor / browser
shortcuts.

### Setup (one-time)

1. Install + launch Wispr Flow.
2. Wispr Flow Settings → Shortcuts:
   - **Push-to-talk** — leave at default (`Fn`).
   - **Hands-free** — Change → press `Ctrl+Option+Space`. The
     setting UI should show that combo.
3. Press the **Wispr Flow** key on the Stream Deck. Wispr's dictation
   indicator appears; speak; tap again to stop.

### Override the hotkey

To use a different combo — e.g. if `Ctrl+Option+Space` clashes with a
window manager you already run — set:

```toml
[wispr]
hotkey = "ctrl+opt+w"
```

in `~/.claudedeck/config.toml` and `make disable && make enable` (or
`launchctl kickstart -k gui/$UID/com.nickboy.claudedeck`) to restart
the daemon. The same combo must be configured in Wispr Flow's
hands-free slot.

Combo grammar: `+`-delimited tokens. Modifiers are `cmd` / `ctrl` /
`opt` / `shift` (`command` / `control` / `option` / `alt` aliases
also accepted). The final token is a single character (`w`, `;`,
…), the literal `space`, or a function key `f1` … `f20`. Wispr Flow
itself requires at least one modifier.

### Diagnostic

`tail -f ~/.claudedeck/daemon.log` while pressing the key:

- Success: `ws-cmd wispr-flow:trigger hotkey=ctrl+opt+space` followed
  by `osascript: wispr trigger sent`.
- Accessibility missing for keystroke synthesis:
  `osascript: wispr trigger error 1002: osascript is not allowed to
  send keystrokes.` macOS gates keystroke synthesis on Accessibility
  separately from "click menu item" (which is what jump-to-tab uses).
  Even if Accessibility is already granted to
  `~/.local/bin/ClaudeDeckDaemon.app`, the keystroke sub-permission
  may not have propagated. Fix: in System Settings → Privacy &
  Security → Accessibility, **toggle the ClaudeDeckDaemon entry
  off and back on**, then `make disable && make enable`.
- Stale grant after re-sign: same as above; toggling refreshes the
  TCC entry against the bundle's stable identifier.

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
