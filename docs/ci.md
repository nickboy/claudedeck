# CI & branch protection

This document captures the CI pipeline, the `gh` commands used to configure
branch protection on `main`, and the known Phase-0 concessions.

## Jobs in `.github/workflows/ci.yml`

All jobs run on `macos-latest` (needed for node-pty behaviour, launchd
smoke, and Bun build parity with Nick's dev machine). Branch protection
on `main` requires **all six** contexts below to pass before a PR can be
merged.

| Job                | Purpose                                                                 |
| ------------------ | ----------------------------------------------------------------------- |
| `install`          | `bun install --frozen-lockfile` — ensures `bun.lockb` is committed & deterministic. |
| `typecheck`        | `tsc --noEmit` across daemon + plugin + cli workspaces.                 |
| `lint`             | `biome check .` — fails on any rule violation (warnings included).      |
| `test-unit`        | `bun test --coverage` — unit tests live co-located (`foo.ts` + `foo.test.ts`). |
| `test-integration` | `bun test daemon/test/integration` — in-process daemon integration.     |
| `build`            | `bun build --compile --target=bun-darwin-arm64` produces the daemon binary and uploads it as an artifact so packaging breakage is caught pre-merge. |

**Not in CI** (hardware-dependent, verified manually before release):

- Tests that touch a real Stream Deck device
- End-to-end launchd installation
- Real `claude.ai` usage-endpoint calls (always mocked with fixtures)
- 24-hour soak test

Speed target: full run ≤ 5 minutes. If it grows past 10 min, split unit
vs integration into separate workflows.

## Phase-0 concessions (temporary)

Two jobs run with `|| true` as a Phase-0 concession so the initial
scaffold passes CI with no tests yet:

- `test-unit`: `bun test --coverage || true`
- `test-integration`: `bun test daemon/test/integration || true`

**Removal deadline:** the first Phase 1 commit that adds real tests
**must** drop both `|| true` suffixes. Do not ship Phase 1 with the
concession still in place.

## Branch protection — `gh` command of record

Run once to apply or re-apply the strict protection on `main`:

```bash
gh api -X PUT repos/nickboy/claudedeck/branches/main/protection \
  --input - <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["install","typecheck","lint","test-unit","test-integration","build"]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 0
  },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_linear_history": true,
  "required_conversation_resolution": true
}
JSON
```

### Rationale for each setting

- `required_status_checks.strict: true` — PR branch must be up-to-date
  with `main` before merge. Forces rebase discipline.
- `required_status_checks.contexts: [6 jobs]` — exactly matches the
  job names in `ci.yml`. **If you rename a job, update this list in the
  same commit and re-apply the `gh api` call.**
- `enforce_admins: true` — Nick chose the strict option; no admin
  bypass, including for himself. Enforces the habit.
- `required_pull_request_reviews.required_approving_review_count: 0` —
  solo project; the PR gate is for CI enforcement, not review approvals.
  `dismiss_stale_reviews: true` keeps the (empty) review state honest.
- `restrictions: null` — anyone with repo access can merge (which for a
  private solo repo is just Nick).
- `allow_force_pushes: false` / `allow_deletions: false` — no history
  rewrites on `main`.
- `required_linear_history: true` — forces rebase or squash merges, no
  merge commits on `main`.
- `required_conversation_resolution: true` — all review comments must
  resolve before merge (harmless on a solo repo, good habit for future
  collaborators).

## Recovery

If protection is accidentally disabled or scrubbed, re-run the `gh api`
command above verbatim. The canonical source of the payload is this
file — keep it in sync with the live repo config.
