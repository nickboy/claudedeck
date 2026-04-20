import type { BridgeState } from "../bridgeClient";

export type MenuView = "default" | "diag";

export interface MenuRender {
  title: string;
  alert: boolean;
}

export interface RenderMenuInput {
  sessions: number;
  bridgeState: BridgeState;
  view: MenuView;
}

/**
 * MENU key (key 15) — minimal Phase 6 implementation. Shows session
 * count + a disconnect marker when the bridge is down. Clicking the
 * key (handled in the SDK adapter) flips the `view` between a
 * default summary and a diagnostic string so users can confirm the
 * daemon's reachable port + bridge state without a CLI round-trip.
 */
export function renderMenu({ sessions, bridgeState, view }: RenderMenuInput): MenuRender {
  const alert = bridgeState !== "connected";
  const marker = alert ? "‼ " : "";

  if (view === "diag") {
    return {
      title: `${marker}${bridgeState === "connected" ? "conn" : bridgeState}\n127.0.0.1:9127`,
      alert,
    };
  }

  return {
    title: `${marker}${sessions} sess${sessions === 1 ? "" : "s"}\nMENU`,
    alert,
  };
}
