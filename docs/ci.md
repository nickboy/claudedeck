# CI & branch protection

This document captures the CI pipeline, the `gh` commands used to configure
branch protection on `main`, and the known Phase-0 concessions.

## Jobs in `.github/workflows/ci.yml`

Five of six jobs run on `ubuntu-latest`; **only `build`** runs on
`macos-latest` because `--target=bun-darwin-arm64` + \`codesign\`
require macOS. The `plutil -lint` check in `hooks/launchd.test.ts`
self-skips on non-Darwin via `test.skipIf(process.platform !==
"darwin")`. Branch protection on `main` requires **all six** contexts
below to pass before a PR can be merged.

### Why not all macos-latest?

\`macos-latest\` runners are billed at **10× the per-minute rate** of
\`ubuntu-latest\`. Keeping cheap jobs on ubuntu drops per-run cost by
~75% without sacrificing coverage (the TypeScript + Bun + unit test
behaviour is identical; only platform-specific paths benefit from a
mac runner).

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

## Matching Ruleset (newer API, belt-and-suspenders)

GitHub's newer Rulesets system runs alongside Legacy Branch Protection.
Both enforce the same rules for defence in depth; the Rulesets view is
what shows up in PR UI next to each check. Recreate via:

```bash
gh api -X POST repos/nickboy/claudedeck/rulesets --input - <<'JSON'
{
  "name": "main-protection",
  "target": "branch",
  "enforcement": "active",
  "conditions": {
    "ref_name": {
      "include": ["refs/heads/main"],
      "exclude": []
    }
  },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "required_status_checks": [
          { "context": "install" },
          { "context": "typecheck" },
          { "context": "lint" },
          { "context": "test-unit" },
          { "context": "test-integration" },
          { "context": "build" }
        ],
        "strict_required_status_checks_policy": true
      }
    }
  ],
  "bypass_actors": []
}
JSON
```

`non_fast_forward` is the Ruleset equivalent of Legacy's
`allow_force_pushes: false`. Nick is not in `bypass_actors`, matching
Legacy's `enforce_admins: true`.

## Recovery

If either layer is accidentally disabled or scrubbed, re-run the
corresponding `gh api` command above verbatim. This file is the
canonical source for both payloads — keep it in sync with the live
repo config. To inspect current state:

```bash
gh api repos/nickboy/claudedeck/branches/main/protection | jq
gh api repos/nickboy/claudedeck/rulesets | jq
```
