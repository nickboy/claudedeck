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

*Everything else in this repository is original work under the top-level
MIT `LICENSE` file.*
