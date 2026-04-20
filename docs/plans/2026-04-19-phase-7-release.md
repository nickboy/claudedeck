# Phase 7 — Release

**Goal:** Tag v0.1.0, package the plugin + daemon into a release
artefact, and publish the GitHub Release. **Repository visibility
stays private** per Nick's instruction — the "flip to public" step
from the upstream plan is deliberately omitted.

## Status

**Branch:** `feat/phase-7-release` (to be created)
**Depends on:** Phases 2–6 all merged
**Estimate:** ~30 min

## What ships

| # | Item | Automation |
| - | ---- | ---------- |
| 1 | Version bump across all workspaces to `0.1.0` (root package.json + daemon/cli/plugin/hooks) | script |
| 2 | Git tag `v0.1.0` on main | manual via `gh` |
| 3 | `.streamDeckPlugin` bundle packaged via `streamdeck pack` (or manual zip). Artefact path: `dist/claudedeck-0.1.0.streamDeckPlugin` | script / make plugin-pack target |
| 4 | Bun-compiled daemon + CLI binaries uploaded alongside: `dist/claudedeck-daemon-0.1.0-arm64` and `dist/claudedeck-0.1.0-arm64`, each signed with the codesign workflow from Phase 1.5 | script reuses `claudedeck install` primitives |
| 5 | Release notes pulling commit log since `v0.0.0` (there is no v0.0.0 — use full log). Highlight phases delivered, known limitations. | script generates draft |
| 6 | GitHub Release via `gh release create v0.1.0 --notes-file ...` with all assets. Repo remains private so the release is visible only to Nick and collaborators. |
| 7 | Phase 7 plan + mirror |

## Non-goals

- Flipping repo visibility to public (Nick: stay private).
- Submitting the plugin to Elgato Marketplace (out of v1).
- Publishing daemon to Homebrew / npm.

## Manual review gate

Before cutting the tag:

- [ ] All CI green on latest main.
- [ ] `bun test` green locally.
- [ ] `make plugin && make plugin-link && make plugin-restart` picks up the 0.1.0 manifest.
- [ ] Soak for 30 min with 2 concurrent `claude` sessions — no crashes, no memory creep past 100 MB RSS.
- [ ] `claudedeck setup --uninstall --skip-launchctl` leaves the system clean.

## Commit strategy

Single branch, single PR. Commits:

1. `chore: bump versions to 0.1.0`
2. `chore(release): pack script producing dist/*.streamDeckPlugin`
3. `docs: Phase 7 plan + RELEASE.md`

Then manually after merge:

```
gh release create v0.1.0 \
  dist/claudedeck-0.1.0.streamDeckPlugin \
  dist/claudedeck-daemon-0.1.0-arm64 \
  dist/claudedeck-0.1.0-arm64 \
  --title "ClaudeDeck v0.1.0" \
  --notes-file RELEASE_NOTES.md \
  --draft
```

Review the draft on GitHub, publish when happy.
