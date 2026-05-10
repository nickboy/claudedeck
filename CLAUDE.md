# ClaudeDeck — Claude Code instructions

Stream Deck MK.2 plugin + Bun daemon for monitoring Claude Code
sessions, relaying permission prompts to physical keys, and showing
Claude Max plan usage. macOS + Ghostty only.

## Overrides of `~/CLAUDE.md`

The parent `~/CLAUDE.md` targets Nick's yadm-managed dotfiles. In
this repo:

1. Use **plain `git`**, never `yadm`. This is a standalone GitHub
   project, not dotfiles.
2. Tests are `bun test`, not `bash ~/test-dotfiles.sh`.
3. No markdownlint gate (Biome handles TS/JSON/YAML; MD is not linted
   yet — do not scan `'**/*.md'` from `~`).

Rules from `~/CLAUDE.md` that **still apply**:

- **No AI attribution in commits.** No `Co-Authored-By: Claude …`,
  no `🤖 Generated with Claude Code` footer, no AI tags in PR bodies.
- Respect existing patterns — check neighbouring files before adding
  new conventions.
- No secrets in the repo.

## Tech stack

- **Runtime:** Bun 1.3+ (`/opt/homebrew/bin/bun`, Homebrew-managed)
- **Language:** TypeScript strict, ES2023, ESM
- **Lint/format:** Biome
- **Tests:** `bun test`; unit tests co-located (`foo.ts` + `foo.test.ts`);
  integration under `daemon/test/integration/`
- **Monorepo:** Bun workspaces — `daemon/`, `plugin/`, `cli/`, `hooks/`
- **Stream Deck CLI:** `@elgato/cli` at `~/.bun/bin/streamdeck`.
  `~/.bun/bin` is **not yet on `$PATH`** — use the absolute path or
  add to `.zshrc` before Phase 2.

## Common commands

| Task | Command |
| --- | --- |
| Typecheck | `bun run typecheck` |
| Lint | `bun run lint` |
| Auto-fix lint/format | `bunx @biomejs/biome check --write .` |
| Run daemon stub | `bun run daemon/src/index.ts` |
| Compile daemon binary (dev only) | `bun build --compile --target=bun-darwin-arm64 daemon/src/index.ts --outfile dist/claudedeck-daemon` |
| Full install (incl. .app bundle + launchd) | `./install.sh` |

## Daemon ships as a `.app` bundle

The installed daemon is **not** a flat binary. It's a macOS `.app`
bundle at `~/.local/bin/ClaudeDeckDaemon.app/`, with the Mach-O at
`Contents/MacOS/claudedeck-daemon` and an `Info.plist` declaring a
**stable** `CFBundleIdentifier = com.nickboy.claudedeck.daemon`.

The bundle layout solves the *path stability* half of macOS TCC:
launchd points at a stable path, the user adds that path to
Accessibility once, the path doesn't churn with rebuilds.

But TCC actually stores its grant against the daemon's **designated
requirement** (DR), not its path. Ad-hoc-signed binaries get a DR
that pins to the binary's cdhash:

```
designated => cdhash H"<hash>"
```

`bun build --compile` is non-deterministic, so every rebuild
produces a new cdhash → new DR → TCC csreq cache mismatch → grant
doesn't apply, even though the path and `CFBundleIdentifier` are
identical. Stable `--identifier` doesn't help here; ad-hoc DRs
don't anchor on identifier.

**The fix is a self-signed Keychain code-signing cert named
`ClaudeDeck Code Signing`**. When `install.ts` detects it
(`security find-identity -p codesigning`, sans `-v` because
self-signed roots are `CSSMERR_TP_NOT_TRUSTED` and that's fine),
codesign uses the cert instead of ad-hoc and the DR becomes:

```
designated => identifier "com.nickboy.claudedeck.daemon" and certificate leaf = H"<cert-sha1>"
```

Cert hash is stable across rebuilds → csreq stable → grant
persists. See `docs/2026-05-10-codesign-tcc-persistence.md` for the
3-minute Keychain Access walkthrough and the cdhash root-cause
deep dive.

`./install.sh` surfaces which signing path was used:

- `signed-with: ClaudeDeck Code Signing (TCC grant survives rebuilds)`
  — cert present, the good path.
- `signed-with: ad-hoc (Accessibility will reset on rebuild)` —
  no cert, fallback path, user must re-grant Accessibility after
  every install.

When you (Claude) modify daemon code, **rebuild via `./install.sh`**.
Don't write a flat binary into `~/.local/bin/claudedeck-daemon` —
that path is reserved for migration cleanup (the install script
deletes any flat file at that path during a fresh install).

The launchd plist points at `…/ClaudeDeckDaemon.app/Contents/MacOS/claudedeck-daemon`
directly, so `launchctl bootstrap` + `KeepAlive` work transparently.

For quick dev iteration without a full reinstall, `bun run daemon/src/index.ts`
is fine — but anything touching the daemon's Accessibility behaviour
needs to go through `install.sh` so the bundle gets re-signed with
the same identity.

If Accessibility breaks after install (silent `-1719` in
`~/.claudedeck/daemon.log`), the daemon's startup preflight now
opens System Settings → Privacy automatically and prints a 3-step
recovery block — the standard "remove + re-add the entry, then
`launchctl kickstart -k gui/$UID/com.nickboy.claudedeck`". Toggle
off+on often doesn't refresh the csreq cache on Tahoe; removing
and re-adding always does.

## Git identity (local to this repo)

Author is set **locally**, not globally. Do not touch `--global` config.

- Name: `Tzu-Hua(Nick) Liu`
- Email: `nickboy@users.noreply.github.com`

If `git config user.email` ever shows `tliu468@gatech.edu` (school
account), re-set it:

```bash
git config user.name "Tzu-Hua(Nick) Liu"
git config user.email "nickboy@users.noreply.github.com"
```

## Branch workflow

`main` is strictly branch-protected (`enforce_admins: true` — no bypass
for Nick). Direct push to `main` is blocked. Every change:

1. `git checkout -b <type>/<slug>` (e.g. `feat/hook-socket`).
2. Commit, push, `gh pr create`.
3. Wait for all 6 CI checks to pass on `macos-latest`: `install`,
   `typecheck`, `lint`, `test-unit`, `test-integration`, `build`.
4. `gh pr merge --squash --delete-branch`.

`required_linear_history: true` — rebase or squash only, no merge
commits. Full protection config + the `gh api` command that enforces
it live in `docs/ci.md`.

## Source of truth

- `docs/plans/2026-04-19-phase-0.md` — Phase 0 execution plan.
- `docs/plans/2026-04-19-phase-1.md` — Phase 1 daemon-core plan.
- `docs/ci.md` — CI pipeline + branch-protection `gh` command.
- `docs/deferred.md` — deliberate scope reductions with rationale and
  re-enable triggers. **Read this before adding anything that sounds
  like it was "missing" from v1 — it may have been skipped on purpose.**
- `NOTICE.md` — third-party attribution (AgentDeck borrow target).
- Upstream plan (Phases 0–7, the full project):
  `~/Library/Application Support/Claude/local-agent-mode-sessions/d89f8624-7abc-40d0-bc77-331e1a24fe9e/139dc1af-a876-49bc-8e16-1ff36131d9e5/local_63b3f7fc-41b8-46f1-9434-d174bbb3f112/outputs/claudedeck-plan.md`.

## Upstream-plan corrections (verified, do not re-derive)

1. **PTY borrow target** is `bridge/src/pty-ringbuffer.ts` from
   `puritysb/AgentDeck@master` (class `PtyRingBuffer`, ~2.1 KB, dep
   `strip-ansi`) — NOT `ptyParser.ts` as named in the upstream plan.
   It's an ANSI-stripping ring buffer, not a `⏺` marker parser.
   The `⏺` state detector is new work in `daemon/src/ptyStateParser.ts`
   (Phase 1, not yet written).
2. **Hook transport** is **stdin** (NOT `$CLAUDE_HOOK_PAYLOAD`), but the
   receiving daemon is **HTTP, not a Unix socket**. AgentDeck's proven
   pattern: `curl -sf -X POST http://127.0.0.1:9127/hooks/$EVENT -d @-`.
   One port (9127) serves `POST /hooks/:event`, `POST /control/:cmd`,
   `GET /health`, and WebSocket upgrade on `GET /ws`. Fire-and-forget
   in Phase 1 — hook returns 200 immediately, never blocks Claude. Real
   permission round-trip (response via `hookSpecificOutput` JSON on
   hook stdout or exit code 0/1/2) is deferred to Phase 4; see
   `docs/deferred.md` §3.

## Known limitations (read before diagnosing)

- **Hook config is read once per Claude session.** Sessions started
  before `install.sh` ran will continue using their pre-install
  settings and won't route hooks to the daemon. `claudedeck status`
  staying at 0 sessions after install usually means the tester is
  watching pre-install Claude sessions — open a new `claude` to
  verify. See `docs/deferred.md` §5.

- **Project-level `.claude/settings.local.json` must include hooks.**
  Claude Code reads the project-local settings file when running
  inside that project directory. If the project file has a
  `permissions` section (common — Claude auto-writes it on first
  permission grant) but no `hooks` section, the global
  `~/.claude/settings.local.json` hooks **do not merge in**. Symptom:
  daemon.log shows no activity when running `claude` inside the
  project even though `claudedeck doctor` is all green.
  Workaround: merge the 7 hook entries into the project file.

- **Plugin restart loses willAppear for already-visible keys.** The
  Stream Deck SDK sometimes doesn't re-fire `willAppear` after
  `streamdeck restart com.nickboy.claudedeck`, leaving the plugin's
  `.actions` list empty. Symptom: `~/.claudedeck/plugin.log` shows
  `visible=0` even though ClaudeDeck profile is on-screen, and
  `setTitle` calls succeed but nothing updates. Workaround: toggle
  the Stream Deck profile off and back to ClaudeDeck once to force
  `willAppear` re-fire. Permanent fix is an SDK quirk — tracked for
  later.

- **Jump-to-tab needs Accessibility on the daemon's `.app` bundle.**
  The daemon spawns `osascript` with `tell application "System Events"
  to … click menu item …` to switch Ghostty tabs. macOS gates this
  through System Settings → Privacy & Security → Accessibility,
  keyed by `~/.local/bin/ClaudeDeckDaemon.app` (the bundle, not the
  inner Mach-O). Symptom of missing grant: slot press foregrounds
  Ghostty but doesn't switch to the right tab. Diagnostic in
  `~/.claudedeck/daemon.log`:

  ```
  accessibility self-test: DENIED — … osascript is not allowed assistive access. (-1719)
  osascript: click error -1719: osascript is not allowed assistive access.
  ```

  Fix: add the bundle path to Accessibility, toggle on. **Grant
  only survives rebuilds if the user installed the self-signed
  Keychain cert** (see "Daemon ships as a `.app` bundle" above) —
  otherwise ad-hoc codesign re-pins the DR to a new cdhash on every
  `./install.sh` and TCC invalidates the grant. The daemon's startup
  preflight catches this case: it opens System Settings → Privacy
  automatically and prints a 3-step recovery block to daemon.log.
  Toggle off+on often doesn't refresh the csreq cache on Tahoe;
  removing and re-adding the entry via `+` always does.

- **PreToolUse is gated on plugin subscription with a 590 s cap.** When
  a Stream Deck plugin is connected (`subs > 0`), the daemon holds the
  hook HTTP response for up to 590 s waiting for a physical key press
  (`permission:respond` WS command). The cap is deliberately 10 s
  under Claude Code's own 600 s per-hook timeout so the user has the
  full window Claude itself would wait. If the user presses within the
  window, the decision (`allow`/`deny`) flows back to Claude via
  `hookSpecificOutput`. If no one presses, the timeout body is empty
  and Claude falls through to its own allow-list — no terminal prompt.
  With no plugin connected, the hook returns immediately.
  See `docs/deferred.md` §3 and `daemon/src/server.ts:17-27` for
  the full sizing history (5 → 20 → 60 → 300 → 590 s).

- **Every PreToolUse is gated, even when Claude would auto-allow.**
  The daemon can't see Claude's current `permissionMode`
  (`default` / `accept-edits` / `bypassPermissions`) — it's not in
  the hook payload. Daemon also doesn't check the user's own
  `permissions.allow` rules. Net effect: hitting the Stream Deck
  YES is required for **every** tool call in every mode, including
  ones Claude would have auto-accepted. This is known UX friction;
  see `docs/2026-04-22-gating-behavior.md` for the four proposed
  solution options (D=cheap/hardcoded list, A=parse allowlist,
  B=Menu-key mode toggle, C=both).

- **Stream Deck unplugged (but SDA running) still blocks.** If the
  physical MK.2 is disconnected but Stream Deck.app is still running
  the plugin, the daemon's `sockets.size > 0` check is still true, so
  it holds the hook for the full 590 s waiting for a press that
  cannot arrive. Workaround: quit Stream Deck.app or
  `streamdeck stop com.nickboy.claudedeck`. Proper fix pending
  (plugin needs to signal the daemon on `onDeviceDidDisconnect`);
  tracked in `docs/2026-04-22-gating-behavior.md`.

## Diagnosing permission issues

When a Stream Deck key press doesn't reach Claude (tool stays blocked
or Claude falls back to the terminal y/n prompt), the fastest first
response is:

```bash
claude --debug hooks --debug-file /tmp/claude-hooks.log
```

`--debug hooks` prints matcher checks, hook exit codes, and stdout
parsing results to the specified log file. Cross-reference three logs
together to pin down where the chain broke:

- `/tmp/claude-hooks.log` — Claude's view: was the hook fired, did it
  exit, what JSON did Claude parse from stdout?
- `~/.claudedeck/daemon.log` — daemon's view: did the hook arrive
  (`hook PreToolUse session=... subs=N`), did a WS key press come back
  (`ws-cmd permission:respond sid=... decision=... hasPending=true`)?
- `~/.claudedeck/plugin.log` — plugin's view:
  `permission:pending incoming`, `repaintPermissions`, `keyDown
  permission.yes focused=... target=...`.

Match the observed state against this decision tree:

| Plugin log on press | Daemon log on press | Suspect |
| --- | --- | --- |
| `target=none` | no new `ws-cmd` line | Focus on a session with no pending. Press the slot for the session waiting on you first, then press Row 2 again. |
| `target=abc...` | no new `ws-cmd` line | Plugin WS disconnected. Row 2 should show `!YES` prefix in this case; pressing will flash an alert instead of the green checkmark. |
| `target=abc...` | `ws-cmd ... hasPending=false` | Pending already cleared before the press (timeout, PostToolUse, or a double-press). |
| `target=abc...` | `ws-cmd ... hasPending=true` | Chain is correct — if Claude still shows y/n, a `permissions.ask` rule is overriding. Check `jq '.permissions.ask' ~/.claude/settings.local.json` and the project-local `.claude/settings.local.json`. |

Source: `docs/2026-04-21-yes-button-bug.md` (verified against source).

## Scope (v1)

In: MK.2 (15 keys), Ghostty, macOS, 10 parallel Claude Code sessions
with LRU overflow, permission keys, Claude Max plan usage.

Out: Stream Deck+/Mini/XL/Neo, Windows, Linux, voice (Wispr Flow
covers), git shortcuts, session kill on long-press.
