# ClaudeDeck v0.1.0 — initial release

> First tagged release of ClaudeDeck: a daemon + Stream Deck MK.2
> plugin that tracks Claude Code sessions live, relays `PreToolUse`
> permission prompts to physical keys, and keeps an eye on your
> Claude Max plan usage.
>
> Private repo; release is visible only to Nick and explicitly-added
> collaborators.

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
  real claude.ai endpoint adapter is Phase 5.2 follow-up (see
  `docs/deferred.md`).
- **One-command install** — `./install.sh` compiles both binaries,
  ad-hoc codesigns them (workaround for `oven-sh/bun#29120`), writes
  hook entries into `~/.claude/settings.local.json` (preserving
  user-authored hooks), writes the LaunchAgent plist, and runs
  `claudedeck doctor` to confirm everything's green.
- **`claudedeck doctor`** — 7 health checks (binary, daemon, hooks,
  LaunchAgent, Claude CLI, config, cookie). Non-zero exit on any
  red.
- **`claudedeck test-roundtrip`** — end-to-end CI smoke; also
  `--port N` for targeting the running daemon.
- **Stream Deck plugin (Node.js, Elgato SDK 2.1)** — 7 action
  UUIDs available: `placeholder`, `sessionSlot`, `permission.yes` /
  `.no` / `.always`, `planUsage`, `menu`.

## Install

```bash
git clone git@github.com:nickboy/claudedeck.git
cd claudedeck
./install.sh                     # auto-start via launchd
# or:
./install.sh --skip-launchctl    # local dev; you start the daemon yourself
```

After install: open Stream Deck.app and drag the seven actions onto
your MK.2. Optional: `make plugin-link` to register the plugin
without Stream Deck.app prompting.

## Known limitations (by design for v1)

- Hook config is read **once per Claude session**. Sessions
  already running when you install won't route hooks through the
  daemon until they're restarted. See `docs/deferred.md` §5.
- Claude.ai plan-usage endpoint shape not yet mapped — the stub
  fetcher returns `{error: "not yet implemented"}`. Phase 5.2
  follow-up. See `docs/deferred.md` §5.2 and §5.3.
- MK.2 only. Stream Deck+/Mini/XL/Neo not supported.
- macOS Apple Silicon only. Linux/Intel not targeted.
- Cookie storage is chmod-600 plain file; Keychain integration
  deferred to v2. See `docs/deferred.md` §6.
- No SQLite persistence; daemon restart clears session history.
  Interface designed for v2 swap-in. See `docs/deferred.md` §4.
- Plugin manifest registers actions but does NOT ship a
  pre-arranged `.streamDeckProfile`. Phase 6 stretch; users drag
  actions onto keys manually.

## Numbers

- **239 unit + integration tests**, all passing on `macos-latest`
  CI via 6-job pipeline (`install`, `typecheck`, `lint`,
  `test-unit`, `test-integration`, `build`).
- Main branch protected with both legacy Branch Protection and
  the newer Ruleset (see `docs/ci.md`). Force push, deletion, and
  admin bypass all disabled.

## Verification before tagging

- [ ] `bun test` green locally
- [ ] `make plugin && make plugin-link` works against Stream Deck.app
- [ ] 30-minute soak with 2+ concurrent `claude` sessions — no
      crashes, no memory creep past 100 MB RSS
- [ ] `claudedeck setup --uninstall --skip-launchctl` leaves the
      system clean

## Tag + release

```bash
git tag v0.1.0
git push origin v0.1.0
make release
gh release create v0.1.0 \
  dist/com.nickboy.claudedeck.streamDeckPlugin \
  dist/claudedeck-daemon \
  dist/claudedeck \
  --title "ClaudeDeck v0.1.0" \
  --notes-file RELEASE_NOTES.md \
  --draft
```

Review the draft on GitHub, publish when happy.
