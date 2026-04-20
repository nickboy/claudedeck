# Phase 6 — Polish

**Goal:** Make the MK.2 experience feel finished: disconnect
indicator, MENU key, README with screenshots, `.streamDeckProfile`
so users can import a 15-key layout with one click. No new
capabilities — visual and UX shine.

## Status

**Branch:** `feat/phase-6-polish` (to be created)
**Depends on:** Phases 2, 3, 4, 5 all merged
**Estimate:** ~1.5 h

## What ships

| # | Item | Tests |
| - | ---- | ----- |
| 1 | Disconnect indicator: when bridge state `disconnected`, all keys (slots, permission, plan, menu) render a dim `‼` badge; restored on reconnect. | render fn tests per action |
| 2 | MENU key (key 15) stub — click currently just toggles a "show diagnostic" title with session count + daemon URL; Phase 7 adds settings overlay | render fn test |
| 3 | README screenshots — pure docs; takes 1 iteration after manual verification |
| 4 | `.streamDeckProfile` with 15 pre-assigned keys for the MK.2 layout. Generated via `streamdeck export-profile` after manual arrangement, checked in. |
| 5 | Colourblind-safe icon hints: shape marker in addition to colour (dot / slash / check). Pure render fn tests |
| 6 | Phase 6 plan + mirror to `~/.claude/plans/` |

## Non-goals

- Ghostty window-focus on slot click. Stretch; requires AppleScript
  or Ghostty CLI that is not guaranteed present. Deferred to v1.1.
- Animated icons / custom fonts. Out.
- Dynamic icon generation via Canvas / SVG (slow on Stream Deck). Out.

## Commit strategy

Single branch, single PR.

1. `feat(plugin): disconnect indicator across all actions`
2. `feat(plugin): MENU key stub`
3. `feat(plugin): colourblind shape markers in render fns`
4. `chore: .streamDeckProfile with default 15-key layout`
5. `docs: README screenshots + Phase 6 plan`

## Verification

- `bun test` green; new tests ~10.
- Manual: drag profile into Stream Deck app; all 15 keys come up
  ready-to-use in the right positions.
- Disconnect daemon → all keys show `‼` within 2 s; reconnect → back
  to normal.
