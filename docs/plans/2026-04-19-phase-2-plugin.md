# Phase 2 — Stream Deck plugin scaffold

**Goal:** A minimal Stream Deck plugin that (a) registers with the
Stream Deck MK.2 at runtime, (b) connects to the daemon's WS on
`127.0.0.1:9127`, and (c) renders a placeholder on all 15 keys whose
colour reflects daemon connection status. Phase 3 adds real session
slots on top; Phase 4 adds permission keys.

---

## Status (live)

**Branch:** `feat/phase-2-plugin-scaffold` (to be created)
**Depends on:** Phases 0, 1, 1.5 (all merged)
**Testable without hardware:** unit tests cover bridgeClient +
action classes. Visual confirmation (keys actually lighting up on the
physical deck) is a manual step at the end — Nick runs it against his
MK.2.

---

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│ Elgato Stream Deck.app (spawns the plugin process)      │
│   └─ internal WS on a local port Stream Deck picks      │
│                                                         │
│      Plugin (Node.js, written by us)                    │
│      ├─ @elgato/streamdeck SDK ←→ Stream Deck.app WS    │
│      ├─ actions/placeholder.ts  (Phase 2)               │
│      └─ bridgeClient.ts ────────┐                       │
└─────────────────────────────────┼───────────────────────┘
                                  │
                                  ▼  ws://127.0.0.1:9127/ws
                         Our daemon (claudedeck-daemon)
```

Two separate WebSocket connections per plugin instance:
1. SDK ↔ Stream Deck app (handled by `@elgato/streamdeck`; we don't manage)
2. Plugin ↔ daemon (our `bridgeClient.ts`)

## Runtime & deps

- **Plugin runtime:** Node.js (mandated by SDK — plugin is NOT a Bun binary)
- **SDK:** `@elgato/streamdeck` (npm)
- **Language:** TypeScript, compiled to JS via Bun (Bun can bundle for Node targets)
- **UUID:** `com.nickboy.claudedeck`
- **Device compatibility:** MK.2 only (5 cols × 3 rows = 15 keys)

## Layout

```
plugin/
├── package.json                    [modify: add @elgato/streamdeck dep]
├── com.nickboy.claudedeck.sdPlugin/
│   ├── manifest.json               [NEW]
│   ├── icon.png                    [NEW, 72x72 placeholder]
│   ├── icon@2x.png                 [NEW, 144x144]
│   └── bin/
│       └── plugin.js               [built output, gitignored]
├── src/
│   ├── plugin.ts                   [entry: wires SDK + action registrations]
│   ├── bridgeClient.ts             [WS client to daemon with reconnect]
│   ├── bridgeClient.test.ts        [unit tests]
│   ├── actions/
│   │   └── placeholder.ts          [SingletonAction subclass]
│   └── actions/
│       └── placeholder.test.ts     [unit tests]
└── tsconfig.json                   [plugin-specific; outputs CJS to bin/]
```

`.sdPlugin` is the Elgato convention — Stream Deck app looks for
`<UUID>.sdPlugin` directories inside the "Plugins" folder. The linking
step below creates that association.

## Modules & tests

| # | File | What | Test |
| - | ---- | ---- | ---- |
| 1 | `manifest.json` | Plugin metadata: UUID, actions, MK.2 profile, min SDK version | JSON-schema validation in CI (future); Phase 2 test: a smoke test that parses and validates required fields |
| 2 | `bridgeClient.ts` | Connect, reconnect with exponential backoff, subscribe to session:/permission: events, emit to caller | 6+ unit tests: connect/disconnect, message parsing, backoff, restore on reconnect |
| 3 | `actions/placeholder.ts` | `SingletonAction` that renders "connected" (green) or "disconnected" (dim) based on bridge state; 15 key-slots handled by identical action instances | 3 unit tests: state→title, state→bg colour, SDK event routing |
| 4 | `plugin.ts` | Entry: instantiate bridgeClient, register placeholder action, wire bridge events → action updates | Smoke test that instantiation + registration doesn't throw |

Coverage target: same as daemon — ≥ 60% overall.

## Key differences from the upstream plan

- **Runtime:** plugin is Node.js, not Bun. We compile `src/*.ts` → `bin/plugin.js` via `bun build --target=node` (Bun can emit Node-compatible bundles without being the runtime).
- **No manual `streamdeck create`:** the CLI is purely interactive with no non-interactive flags. We scaffold manifest + .sdPlugin directory manually; users run `streamdeck link` after install to register with Stream Deck app.
- **Label:** `com.nickboy.claudedeck` (matches daemon's LaunchAgent).
- **`~/.bun/bin` PATH:** still required for the `streamdeck` command post-install; users either add it to `.zshrc` or symlink `streamdeck` to `/opt/homebrew/bin`. Documented in Phase 2 README addition.

## bridgeClient contract

```ts
type BridgeState = "disconnected" | "connecting" | "connected";

interface BridgeClientOptions {
  url?: string;        // default ws://127.0.0.1:9127/ws
  initialBackoffMs?: number;  // default 500
  maxBackoffMs?: number;       // default 30000
  WebSocketImpl?: typeof WebSocket;  // injectable for tests
}

interface BridgeClient extends EventEmitter {
  state: BridgeState;
  start(): void;
  stop(): void;
  send(cmd: WsCommand): void;

  // events:
  //   "state"   (bridgeState) => void
  //   "event"   (wsEvent)      => void
}
```

Reconnect: exponential backoff 500ms → 1s → 2s → … capped at 30s.
Jitter: ±20%. On reconnect, resubscribe (no-op today; future: replay missed state snapshot via `/health` + subscription).

## Manifest.json skeleton

```json
{
  "Name": "ClaudeDeck",
  "Version": "0.2.0",
  "Author": "nickboy",
  "Description": "Monitor Claude Code sessions on Stream Deck MK.2.",
  "UUID": "com.nickboy.claudedeck",
  "SDKVersion": 2,
  "OS": [{ "Platform": "mac", "MinimumVersion": "14" }],
  "Software": { "MinimumVersion": "6.4" },
  "Icon": "icon",
  "CodePath": "bin/plugin.js",
  "Nodejs": { "Version": "20", "Debug": "enabled" },
  "Actions": [
    {
      "Name": "Placeholder",
      "UUID": "com.nickboy.claudedeck.placeholder",
      "Icon": "icon",
      "Tooltip": "ClaudeDeck — waiting for daemon",
      "SupportedInMultiActions": false,
      "States": [{ "Image": "icon", "TitleAlignment": "middle" }]
    }
  ],
  "ApplicationsToMonitor": { "mac": ["com.mitchellh.ghostty"] }
}
```

## Manual steps (post-merge, run once on Nick's machine)

1. `cd ~/workspace/claudedeck && git pull`
2. `./install.sh --skip-launchctl` (rebuilds + re-codesigns binaries; picks up new plugin code too)
3. **Build the plugin bundle:** `make plugin` (new Makefile target: runs `bun build --target=node plugin/src/plugin.ts --outfile plugin/com.nickboy.claudedeck.sdPlugin/bin/plugin.js`)
4. **Add `~/.bun/bin` to PATH** in `.zshrc` (so `streamdeck link` resolves) OR symlink:
   ```
   ln -s ~/.bun/bin/streamdeck /opt/homebrew/bin/streamdeck
   ```
5. **Register plugin:** `streamdeck link ~/workspace/claudedeck/plugin/com.nickboy.claudedeck.sdPlugin`
6. **Open Stream Deck app** — plugin now appears in the Actions sidebar. Drag "Placeholder" onto any of the 15 keys; they should all show connected/disconnected badge. Add 15 of them for the full MK.2 layout.
7. Start or keep `claudedeck-daemon` running; placeholder keys should transition disconnected → connected within 2s.

Phase 3 replaces "Placeholder" with "SessionSlot" (keys 1–10), "PermissionKey", "PlanUsage", and "Menu". Same action-drag UX; users remove old keys and add new ones.

## Commit strategy

Single branch, single PR. Commits:

1. `feat(plugin): install @elgato/streamdeck + manifest.json`
2. `feat(plugin): bridgeClient with reconnect backoff (unit tests)`
3. `feat(plugin): placeholder action + plugin entry wiring`
4. `chore: Makefile target for plugin bundle build`
5. `docs: phase 2 plan + README plugin install section`

## Verification

- `bun test` green end-to-end (add ~10-15 tests for plugin)
- CI still passing (we don't invoke `streamdeck` in CI — pure unit tests)
- **Manual:** Nick drags 15 placeholder actions onto his MK.2, they all reflect bridge state correctly
- **Regression:** Phase 1.5 install flow still works; daemon + plugin coexist

## Risks & mitigations

- **`@elgato/streamdeck` SDK may require Node.js-specific APIs** not polyfilled by Bun's compile target. Mitigation: we build for Node (`--target=node`), not Bun. Plugin is pure JS in the output.
- **Stream Deck app version mismatch.** Nick's version: 7.4.1. SDK minimum requires 6.4; we're fine.
- **Icon assets missing cause manifest load failure.** Phase 2 ships placeholder 72x72 + 144x144 PNGs generated by a small node script or checked in.
- **Hot reload during dev:** `streamdeck restart com.nickboy.claudedeck` picks up new plugin.js builds without re-link. Documented in Makefile `plugin-restart` target.

## Not doing in Phase 2

- Real session slot rendering (Phase 3)
- Permission keys (Phase 4)
- Plan usage poller (Phase 5)
- Icon polish / colourblind-friendly SVGs (Phase 6)
- Ghostty window focus on slot click (Phase 6 stretch)
