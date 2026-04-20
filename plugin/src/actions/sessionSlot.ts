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
   * Resolves a Stream Deck action context to the 0-indexed slot it
   * occupies on the MK.2. Stream Deck's SDK exposes coordinates
   * (`action.coordinates`) on the event payload; the entry wires this
   * mapping up using the plugin's key layout.
   */
  slotForAction: (actionId: string) => number | undefined;
}

/**
 * Stream Deck action class for a single Claude session slot. UUID
 * `com.nickboy.claudedeck.sessionSlot`. Thin adapter — render logic is
 * in `renderSessionSlot`, state in `SessionSlotManager`.
 */
@action({ UUID: "com.nickboy.claudedeck.sessionSlot" })
export class SessionSlotAction extends SingletonAction {
  constructor(private readonly deps: SessionSlotActionDeps) {
    super();
  }

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const slot = this.deps.slotForAction(ev.action.id);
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
    const slot = this.deps.slotForAction(ev.action.id);
    if (slot === undefined) return;
    const session = this.deps.manager.sessionAt(slot);
    if (!session) return;
    this.deps.bridge.send({ type: "session:focus", sessionId: session.sessionId });
  }
}
