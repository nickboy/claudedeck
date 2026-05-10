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

ClaudeDeck does not ship its own speech-to-text — Wispr Flow is a
better standalone experience for that. To trigger voice input from a
Stream Deck key:

1. In Stream Deck.app, drag the built-in **System → Hotkey** action
   onto any free key (for example, swap out one of the 10 session
   slots if you only ever run a handful of sessions).
2. Click the key, open the Hotkey inspector on the right, and record
   the Wispr Flow shortcut (default: hold `Option`).
3. Press the key to start/stop dictation — Wispr Flow's transcript
   drops directly into the focused app (Ghostty + Claude).

This keeps ClaudeDeck's 15 keys available for session tracking +
permissions, and lets Wispr Flow own the STT pipeline. If you don't
use Wispr Flow, bind the same Hotkey action to macOS's built-in
dictation shortcut instead.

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
