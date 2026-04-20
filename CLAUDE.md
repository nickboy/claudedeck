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
| Compile daemon binary | `bun build --compile --target=bun-darwin-arm64 daemon/src/index.ts --outfile dist/claudedeck-daemon` |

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

## Pending cleanup

- `.github/workflows/ci.yml` has `|| true` on `test-unit` and
  `test-integration` as a Phase-0 concession. **Remove both in the
  first Phase 1 commit that adds real tests.**
- Add `~/.bun/bin` to `$PATH` before Phase 2 `streamdeck create`.

## Known limitations (read before diagnosing)

- **Hook config is read once per Claude session.** Sessions started
  before `install.sh` ran will continue using their pre-install
  settings and won't route hooks to the daemon. `claudedeck status`
  staying at 0 sessions after install usually means the tester is
  watching pre-install Claude sessions — open a new `claude` to
  verify. See `docs/deferred.md` §5.

## Scope (v1)

In: MK.2 (15 keys), Ghostty, macOS, 10 parallel Claude Code sessions
with LRU overflow, permission keys, Claude Max plan usage.

Out: Stream Deck+/Mini/XL/Neo, Windows, Linux, voice (Wispr Flow
covers), git shortcuts, session kill on long-press.
