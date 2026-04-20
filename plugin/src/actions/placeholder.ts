import type { BridgeState } from "../bridgeClient";

export interface PlaceholderRender {
  title: string;
  highlight: boolean;
}

/**
 * Pure function mapping bridge state to what every Stream Deck key
 * renders for the Phase 2 placeholder action. Testable in isolation;
 * the thin SDK adapter below passes the result into `key.setTitle` and
 * `key.showOk`/`showAlert`.
 */
export function renderPlaceholder(state: BridgeState): PlaceholderRender {
  switch (state) {
    case "connected":
      return { title: "ClaudeDeck\nready", highlight: true };
    case "connecting":
      return { title: "connecting…", highlight: false };
    default:
      return { title: "ClaudeDeck\noffline", highlight: false };
  }
}
