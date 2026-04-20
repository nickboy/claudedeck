# Third-party attributions

## AgentDeck — [puritysb/AgentDeck](https://github.com/puritysb/AgentDeck)

- **License:** MIT
- **Copyright:** Copyright (c) 2025 SerendipityBound
- **Borrowed file(s):** `bridge/src/pty-ringbuffer.ts` (~2.1 KB), imported
  as `daemon/src/ptyRingBuffer.ts` in Phase 1 (not yet copied at the
  Phase 0 scaffold stage).
- **Exports:** `PtyRingBuffer` class with methods `push`,
  `getAroundTimestamp`, `getTail`, `getAll`, `getSize`, `clear`.
- **Runtime dependency:** `strip-ansi`.
- **Purpose:** circular ring buffer with ANSI stripping and timestamping
  for `node-pty` output; downstream `⏺` marker state detection is
  written from scratch in ClaudeDeck (not inherited from AgentDeck).
- The full MIT license text will be preserved as a header comment in the
  copied file when borrowed in Phase 1.4.

---

## AgentDeck — Anthropic OAuth usage endpoint schema

The endpoint URL (`https://api.anthropic.com/api/oauth/usage`), the
`Authorization: Bearer` + `anthropic-beta: oauth-2025-04-20` header
pair, the response-field resilience strategy (tolerate `utilization`
/ `percentage` / `percent` / `usage` variants; `resets_at` /
`resetsAt` / `reset_at`), and the Keychain service name
(`Claude Code-credentials`) were all identified from AgentDeck's
`bridge/src/usage-api.ts`. Our `daemon/src/claudeAiFetcher.ts` is a
fresh implementation in ClaudeDeck's style; no code was copied
verbatim, only the observable protocol behaviour was adopted.

License: MIT, © 2025 SerendipityBound.

---

*Everything else in this repository is original work under the top-level
MIT `LICENSE` file.*
