import {
  type KeyDownEvent,
  SingletonAction,
  type WillAppearEvent,
  action,
} from "@elgato/streamdeck";
import type { SessionSnapshot, SessionState } from "../../../daemon/src/types";
import type { BridgeClient } from "../bridgeClient";
import type { SessionSlotManager } from "../sessionSlots";

export interface SessionSlotRender {
  title: string;
  backgroundHex: string;
  dim: boolean;
  pulse: boolean;
}

/** Colour palette for each SessionState. Public for test readability. */
export const STATE_COLOURS: Record<SessionState, string> = {
  idle: "#4a5060",
  thinking: "#2b6cb0",
  tool: "#b7791f",
  "permission-pending": "#c53030",
  done: "#2f855a",
  error: "#742a2a",
};

/** Empty-slot background. Distinct so the key reads as "no session here". */
export const EMPTY_SLOT_BG = "#1c1f26";

/** Key label truncation budget — MK.2 keys are ~72px wide. */
const TITLE_MAX_CHARS = 10;

/**
 * Pure function mapping a session snapshot (possibly undefined — empty
 * slot) and the currently-focused session id to what the Stream Deck
 * key should display. Tested in isolation; the SDK adapter below is a
 * thin wrapper that calls `setTitle` + optionally `setImage`.
 */
export function renderSessionSlot(
  session: SessionSnapshot | undefined,
  focusedSessionId: string | undefined,
): SessionSlotRender {
  if (!session) {
    return {
      title: "",
      backgroundHex: EMPTY_SLOT_BG,
      dim: true,
      pulse: false,
    };
  }

  const base = basename(session.cwd);
  const truncated = truncate(base, TITLE_MAX_CHARS);
  const focused = session.sessionId === focusedSessionId;
  const title = focused ? `▸ ${truncated}` : truncated;

  return {
    title,
    backgroundHex: STATE_COLOURS[session.state],
    dim: false,
    pulse: session.state === "permission-pending",
  };
}

function basename(p: string): string {
  if (!p) return "";
  // Strip trailing slashes, then take everything after the last slash.
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max);
}

/**
 * SVG data URL for the Stream Deck SDK's `setImage`. Empty slots get
 * the static `>_` placeholder; active slots get a solid state-color
 * swatch so the physical key is visually coded `idle` / `thinking` /
 * `tool` / `permission-pending` / `done` / `error` at a glance. Title
 * text (set separately via `setTitle`) renders on top of this image.
 */
export function renderSessionSlotImage(render: { backgroundHex: string; dim: boolean }): string {
  const iconOverlay = render.dim
    ? `<rect x="12" y="20" width="48" height="32" rx="4" fill="none" stroke="#89b4fa" stroke-width="2"/><text x="36" y="42" font-family="monospace" font-size="14" font-weight="bold" fill="#89b4fa" text-anchor="middle">&gt;_</text>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72"><rect width="72" height="72" fill="${render.backgroundHex}"/>${iconOverlay}</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/* ----------------------------------------------------------------------
 * SDK adapter
 *
 * Mirrors plugin/src/plugin.ts PlaceholderAction: thin class wrapping
 * the pure `renderSessionSlot` above. Not directly unit-tested — the
 * behaviour that matters is in renderSessionSlot and in
 * SessionSlotManager, both of which have their own tests.
 * -------------------------------------------------------------------- */

export interface SessionSlotActionDeps {
  bridge: BridgeClient;
  manager: SessionSlotManager;
  /**
   * Returns the currently focused session id, if any. Injected rather
   * than stored on the action so the plugin entry is the single owner
   * of focus state.
   */
  getFocusedSessionId: () => string | undefined;
  /**
   * Optional resolver from a Stream Deck action context id to the
   * 0-indexed slot it occupies on the MK.2. Defaults to the
   * coordinate-based helper (`slotFromCoordinates`) applied on each
   * event's `action.coordinates`. Override for tests or custom
   * layouts.
   */
  slotForAction?: (actionId: string) => number | undefined;
}

/**
 * Map MK.2 key coordinates to the 0-indexed slot number. Keys on rows
 * 0-1 (the top two rows) map to slots 0-9 in reading order (left→right,
 * top→bottom). Row 2 is reserved for permission / plan / menu keys and
 * returns undefined here, leaving its display handled by other actions.
 */
export function slotFromCoordinates(
  coords: { column: number; row: number } | undefined,
): number | undefined {
  if (!coords) return undefined;
  if (coords.row < 0 || coords.row > 1) return undefined;
  if (coords.column < 0 || coords.column > 4) return undefined;
  return coords.row * 5 + coords.column;
}

/**
 * Stream Deck action class for a single Claude session slot. UUID
 * `com.nickboy.claudedeck.session-slot`. Thin adapter — render logic is
 * in `renderSessionSlot`, state in `SessionSlotManager`.
 */
@action({ UUID: "com.nickboy.claudedeck.session-slot" })
export class SessionSlotAction extends SingletonAction {
  constructor(private readonly deps: SessionSlotActionDeps) {
    super();
  }

  private slotFor(ev: { action: { id: string; coordinates?: { column: number; row: number } } }):
    | number
    | undefined {
    if (this.deps.slotForAction) return this.deps.slotForAction(ev.action.id);
    return slotFromCoordinates(ev.action.coordinates);
  }

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const slot = this.slotFor(
      ev as { action: { id: string; coordinates?: { column: number; row: number } } },
    );
    if (slot === undefined) {
      const { title } = renderSessionSlot(undefined, undefined);
      await ev.action.setTitle(title);
      return;
    }
    const session = this.deps.manager.sessionAt(slot);
    const { title } = renderSessionSlot(session, this.deps.getFocusedSessionId());
    await ev.action.setTitle(title);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    const slot = this.slotFor(
      ev as { action: { id: string; coordinates?: { column: number; row: number } } },
    );
    if (slot === undefined) return;
    const session = this.deps.manager.sessionAt(slot);
    if (!session) return;
    this.deps.bridge.send({ type: "session:focus", sessionId: session.sessionId });
    // session:jump is a separate command (pure side-effect on the
    // daemon) so the user pressing a slot from any other app — Chrome,
    // Slack, whatever — gets Ghostty foregrounded AND the right tab
    // selected. session:focus alone only updates plugin-internal
    // focus state and wouldn't move the macOS focus.
    this.deps.bridge.send({ type: "session:jump", sessionId: session.sessionId });
  }
}
