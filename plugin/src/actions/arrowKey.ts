import type { BridgeState } from "../bridgeClient";

export interface ArrowKeyRender {
  title: string;
}

/**
 * Pure render fn for the up/down arrow keys. Title is intentionally
 * empty — the button's visual is carried entirely by the SVG icon
 * in `images/arrow-up.svg` / `images/arrow-down.svg`. When the
 * bridge is offline, we prefix `!` so the user can see a press
 * won't reach the daemon (same convention as the permission keys
 * and the Wispr Flow trigger).
 */
export function renderArrowKey(state: BridgeState): ArrowKeyRender {
  return { title: state === "connected" ? "" : "!" };
}
