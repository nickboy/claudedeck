# ClaudeDeck plugin

Stream Deck MK.2 plugin. Connects to the ClaudeDeck daemon on
`ws://127.0.0.1:9127/ws` and reflects session state on the 15 keys.

## Manual registration (one-time)

```bash
make plugin              # builds plugin/com.nickboy.claudedeck.sdPlugin/bin/plugin.js
make plugin-link         # streamdeck link → registers with Stream Deck.app
# Open Stream Deck.app → Actions → drag "Placeholder" onto keys
```

For hot reload during dev after editing plugin code:

```bash
make plugin-restart
```

Both `plugin-link` and `plugin-restart` shell out to
`~/.bun/bin/streamdeck`. If that's not on your `$PATH`, symlink it
from `/opt/homebrew/bin/streamdeck` or add `~/.bun/bin` to `.zshrc`.

## Tests

Pure TypeScript units under `src/**/*.test.ts`. Run from repo root:
`bun test`.

- `bridgeClient.test.ts` — 12 tests covering connect / reconnect
  backoff / message queue / state events.
- `actions/placeholder.test.ts` — 4 tests on the pure render function
  (no SDK needed).
