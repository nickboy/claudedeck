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
  /**
   * Always empty for active session slots — we draw the name in the
   * SVG ourselves so the layout (name top, donut middle) survives
   * regardless of any per-key TitleAlignment override the user
   * created when first dragging the action onto a button. Stream
   * Deck app caches per-key title settings, so changing the
   * manifest default is a no-op for already-placed keys.
   *
   * Empty slots still use the SDK title path (the manifest default
   * is fine when we have nothing to draw on top of state color).
   */
  title: string;
  /** The name to render inside the SVG, with focus marker if any. */
  displayName?: string;
  backgroundHex: string;
  dim: boolean;
  pulse: boolean;
  contextFillPercent?: number;
  contextFillColor?: string;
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

/** Key label truncation budget when no context % is shown. */
const TITLE_MAX_CHARS = 10;

/**
 * Tighter truncation when we add a second-line `XX%`. Keeps both
 * lines from spilling into each other on the 72×72 surface.
 */
const TITLE_MAX_CHARS_WITH_CONTEXT = 8;

/** Catppuccin Mocha threshold colors — same palette as Plan Usage key. */
const CONTEXT_BAR_GREEN = "#94e2d5";
const CONTEXT_BAR_YELLOW = "#f9e2af";
const CONTEXT_BAR_RED = "#f38ba8";

function contextBarColor(percentUsed: number): string {
  if (percentUsed >= 80) return CONTEXT_BAR_RED;
  if (percentUsed >= 50) return CONTEXT_BAR_YELLOW;
  return CONTEXT_BAR_GREEN;
}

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

  const focused = session.sessionId === focusedSessionId;
  const ctx = session.contextUsage;
  const charBudget = ctx ? TITLE_MAX_CHARS_WITH_CONTEXT : TITLE_MAX_CHARS;
  const base = basename(session.cwd);
  const truncated = truncate(base, charBudget);
  const displayName = focused ? `▸ ${truncated}` : truncated;

  return {
    // Empty SDK title — see SessionSlotRender comment. We draw
    // displayName in the SVG instead so it lands at y=12 regardless
    // of any per-key TitleAlignment cached by the Stream Deck app.
    title: "",
    displayName,
    backgroundHex: STATE_COLOURS[session.state],
    dim: false,
    pulse: session.state === "permission-pending",
    contextFillPercent: ctx?.percentUsed,
    contextFillColor: ctx ? contextBarColor(ctx.percentUsed) : undefined,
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
export function renderSessionSlotImage(render: {
  backgroundHex: string;
  dim: boolean;
  displayName?: string;
  contextFillPercent?: number;
  contextFillColor?: string;
}): string {
  const iconOverlay = render.dim
    ? `<rect x="12" y="20" width="48" height="32" rx="4" fill="none" stroke="#89b4fa" stroke-width="2"/><text x="36" y="42" font-family="monospace" font-size="14" font-weight="bold" fill="#89b4fa" text-anchor="middle">&gt;_</text>`
    : "";

  // Session name at the very top of the button — drawn in SVG (not
  // via the SDK title) so its alignment isn't subject to any per-key
  // TitleAlignment override the user set when first placing the
  // action. With Stream Deck tilted, the top-row pixels are the
  // most readable spot. y=14 lands the text baseline well into the
  // top edge while leaving a tiny breathing margin.
  const nameOverlay =
    !render.dim && render.displayName
      ? `<text x="36" y="14" font-family="-apple-system, sans-serif" font-size="11" font-weight="600" fill="#fff" text-anchor="middle">${escapeForSvg(render.displayName)}</text>`
      : "";

  // Donut ring reflecting context-window % when known. Visual
  // language matches the Plan Usage key (which uses the same arc).
  // Centered at (36, 44) — vertically positioned so the ring sits
  // BELOW the y=14 name and a touch above the bottom edge, since
  // the user reads the deck at a tilt and the bottom rows are the
  // hardest pixels to see. Big % text in the donut centre carries
  // the number so the user sees it at a glance.
  //
  // The arc is a stroked circle with stroke-dasharray set to the
  // circumference and stroke-dashoffset sized so the visible portion
  // matches the percent. transform="rotate(-90)" puts the start at
  // 12 o'clock instead of 3.
  let donut = "";
  if (!render.dim && typeof render.contextFillPercent === "number" && render.contextFillColor) {
    const cx = 36;
    const cy = 44;
    const r = 18;
    const circumference = 2 * Math.PI * r; // ~113.10
    const visibleFraction = Math.max(0, Math.min(100, render.contextFillPercent)) / 100;
    const dashoffset = (circumference * (1 - visibleFraction)).toFixed(2);
    const dasharray = circumference.toFixed(2);
    const arc =
      render.contextFillPercent > 0
        ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${render.contextFillColor}" stroke-width="6" stroke-linecap="round" stroke-dasharray="${dasharray}" stroke-dashoffset="${dashoffset}" transform="rotate(-90 ${cx} ${cy})"/>`
        : "";
    donut =
      `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#000" stroke-opacity="0.35" stroke-width="6"/>${arc}` +
      `<text x="${cx}" y="${cy + 5}" font-family="-apple-system, sans-serif" font-size="16" font-weight="bold" fill="#fff" text-anchor="middle">${render.contextFillPercent}%</text>`;
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72"><rect width="72" height="72" fill="${render.backgroundHex}"/>${iconOverlay}${donut}${nameOverlay}</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// XML-escape session names that might contain `<`/`>`/`&` so the SVG
// stays valid. Cwd basenames are user-controlled (project folder
// names), so we can't trust them blindly.
function escapeForSvg(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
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
 * Map MK.2 key coordinates to the 0-indexed slot number. Slots live
 * on row 0 only (was rows 0+1 before the 5-session layout overhaul).
 * Row 1 is now permission / wispr / plan and row 2 is page-nav +
 * menu — both handled by other action UUIDs. Returning undefined
 * for off-row coordinates leaves those keys' display to whichever
 * action UUID is assigned to them by the profile.
 */
export function slotFromCoordinates(
  coords: { column: number; row: number } | undefined,
): number | undefined {
  if (!coords) return undefined;
  if (coords.row !== 0) return undefined;
  if (coords.column < 0 || coords.column > 4) return undefined;
  return coords.column;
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
