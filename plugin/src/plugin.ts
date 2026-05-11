import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Ensure cwd points at the .sdPlugin directory (this file's parent)
// so @elgato/streamdeck can read manifest.json via its default
// relative path resolution. Stream Deck.app typically sets cwd to the
// plugin root, but this guards against future behaviour changes.
try {
  process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
} catch {
  // cwd change is advisory; `import.meta.url` may not resolve in some
  // bundled runtimes. Let the SDK fall through to its own lookup.
}

const PLUGIN_LOG = join(homedir(), ".claudedeck", "plugin.log");
const plog = (msg: string): void => {
  try {
    appendFileSync(PLUGIN_LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // log writing is best-effort; never take down the plugin over it.
  }
};

// Visibility for silent crashes. SDA respawns the plugin on uncaught
// exceptions with no user feedback; these handlers at least leave a
// trace in ~/.claudedeck/plugin.log so the respawn cycle is
// debuggable. Do NOT call process.exit — let SDA handle the restart.
process.on("uncaughtException", (err: Error) => {
  plog(`FATAL uncaughtException: ${err.message}\n${err.stack ?? "(no stack)"}`);
});
process.on("unhandledRejection", (reason: unknown) => {
  const msg = reason instanceof Error ? `${reason.message}\n${reason.stack ?? ""}` : String(reason);
  plog(`FATAL unhandledRejection: ${msg}`);
});

import streamDeck, {
  type KeyDownEvent,
  type KeyUpEvent,
  SingletonAction,
  type WillAppearEvent,
  action,
} from "@elgato/streamdeck";
import type {
  PlanMetric,
  PlanMetricKey,
  PlanUsageSnapshot,
  SessionSnapshot,
  WsEvent,
} from "../../daemon/src/types";
import { renderArrowKey } from "./actions/arrowKey";
import { type MenuView, renderMenu } from "./actions/menu";
import {
  PERMISSION_DECISION,
  type PendingPermissionTarget,
  type PermissionKind,
  renderPermissionKey,
  resolvePendingTarget,
} from "./actions/permission";
import { renderPlaceholder } from "./actions/placeholder";
import { PlanAutoCycle } from "./actions/planAutoCycle";
import { cyclePlanMode, renderPlanUsage, renderPlanUsageImage } from "./actions/planUsage";
import {
  SessionSlotAction,
  renderSessionSlot,
  renderSessionSlotImage,
  slotFromCoordinates,
} from "./actions/sessionSlot";
import { renderWisprFlow } from "./actions/wisprFlow";
import { BridgeClient, type BridgeState } from "./bridgeClient";
import { SessionSlotManager } from "./sessionSlots";

// Node 20 (Stream Deck's bundled runtime) lacks a global WebSocket.
// Explicitly inject the `ws` package so the bridge client has
// something to instantiate. In Bun / Node 22+ the global is present
// and BridgeClient would fall back to it automatically.
const wsModule = (await import("ws")) as unknown as {
  WebSocket: new (url: string) => unknown;
  default?: new (url: string) => unknown;
};
const WSImpl = (wsModule.WebSocket ?? wsModule.default) as unknown as typeof WebSocket;
const bridge = new BridgeClient({ WebSocketImpl: WSImpl });
const slotManager = new SessionSlotManager({ now: () => Date.now() });

// Module-level shared state written by bridge events, read by action
// render cycles. Keeping it flat keeps each action class tiny.
let focusedSessionId: string | undefined;
// Every session that currently has a pending PreToolUse permission,
// keyed by sessionId. Populated on `permission:pending`, cleared on
// `permission:resolved` / `session:update` with hasPendingPermission
// false / `session:remove`. Lets two concurrent Claude sessions each
// queue their own permission; user focuses one via a slot press to
// decide which YES/NO applies.
const pendingBySession = new Map<string, { toolName: string }>();
let planMetrics: PlanMetric[] = [];
let planMode: PlanMetricKey = "fiveHour";
let planError: string | undefined;
let menuView: MenuView = "default";

function currentPending(): PendingPermissionTarget | undefined {
  return resolvePendingTarget(focusedSessionId, pendingBySession);
}

// ─── Placeholder ─────────────────────────────────────────────────────

@action({ UUID: "com.nickboy.claudedeck.placeholder" })
class PlaceholderAction extends SingletonAction {
  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const { title } = renderPlaceholder(bridge.state);
    await ev.action.setTitle(title);
  }
}

// ─── Permission keys ─────────────────────────────────────────────────

abstract class PermissionAction extends SingletonAction {
  abstract readonly kind: PermissionKind;

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const { title } = renderPermissionKey(this.kind, currentPending(), bridge.state);
    await ev.action.setTitle(title);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    const target = currentPending();
    plog(
      `keyDown permission.${this.kind} focused=${focusedSessionId?.slice(0, 8) ?? "none"} target=${target?.sessionId.slice(0, 8) ?? "none"} totalPending=${pendingBySession.size} bridge=${bridge.state}`,
    );
    // No pending target → show alert (red X flash), don't fake a
    // confirmation. Previously returned silently, leaving the user
    // to wonder whether their press registered at all.
    if (!target) {
      await ev.action.showAlert();
      return;
    }
    // bridge.send returns false when WS is disconnected and the
    // command was queued rather than transmitted. Show alert instead
    // of the Stream Deck's default ok-checkmark so the user knows
    // Claude won't act on this press (see yes-button-bug.md Suspect A).
    const sent = bridge.send({
      type: "permission:respond",
      sessionId: target.sessionId,
      decision: PERMISSION_DECISION[this.kind],
      // `kind` lets the daemon distinguish ALWAYS (option 2 → 2\r,
      // adds tool to project allowlist) from YES (option 1 → 1\r,
      // single-call). decision alone can't disambiguate because
      // both YES and ALWAYS map to "allow".
      kind: this.kind,
    });
    if (!sent) {
      plog(`keyDown permission.${this.kind} DROPPED bridge=${bridge.state}`);
      await ev.action.showAlert();
      return;
    }
    await ev.action.showOk();
  }
}

@action({ UUID: "com.nickboy.claudedeck.permission.yes" })
class PermissionYesAction extends PermissionAction {
  readonly kind: PermissionKind = "yes";
}

@action({ UUID: "com.nickboy.claudedeck.permission.no" })
class PermissionNoAction extends PermissionAction {
  readonly kind: PermissionKind = "no";
}

@action({ UUID: "com.nickboy.claudedeck.permission.always" })
class PermissionAlwaysAction extends PermissionAction {
  readonly kind: PermissionKind = "always";
}

// ─── Plan usage (key 14) ─────────────────────────────────────────────

@action({ UUID: "com.nickboy.claudedeck.plan-usage" })
class PlanUsageAction extends SingletonAction {
  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const render = renderPlanUsage(planMetrics, planMode, planError);
    await ev.action.setTitle(render.title);
    await (ev.action as { setImage: (url: string) => Promise<void> }).setImage(
      renderPlanUsageImage(render),
    );
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    const keys = planMetrics.map((m) => m.key);
    if (keys.length === 0) return;
    planMode = cyclePlanMode(keys, planMode);
    const render = renderPlanUsage(planMetrics, planMode, planError);
    await ev.action.setTitle(render.title);
    await (ev.action as { setImage: (url: string) => Promise<void> }).setImage(
      renderPlanUsageImage(render),
    );
    // Reset the auto-cycle timer so the user gets a full window with
    // their chosen metric before the next auto-flip.
    planAutoCycle.restart();
  }
}

// ─── Wispr Flow trigger ──────────────────────────────────────────────

@action({ UUID: "com.nickboy.claudedeck.wispr-flow" })
class WisprFlowAction extends SingletonAction {
  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const { title } = renderWisprFlow(bridge.state);
    await ev.action.setTitle(title);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    plog(`keyDown wispr-flow bridge=${bridge.state}`);
    // Press-and-hold UX: keyDown starts hands-free dictation,
    // keyUp stops it. Matches Wispr Flow's `Fn` push-to-talk
    // muscle memory — hold to dictate, release to stop.
    const sent = bridge.send({ type: "wispr-flow:start" });
    if (!sent) {
      // Daemon offline — drop the press and surface the alert.
      await ev.action.showAlert();
      return;
    }
    // Skip showOk on keyDown; the green check would clobber the
    // press-and-hold visual feedback. The keyUp handler signals
    // completion instead.
  }

  override async onKeyUp(ev: KeyUpEvent): Promise<void> {
    plog(`keyUp wispr-flow bridge=${bridge.state}`);
    const sent = bridge.send({ type: "wispr-flow:stop" });
    if (!sent) {
      await ev.action.showAlert();
      return;
    }
    await ev.action.showOk();
  }
}

// ─── Arrow keys (row 2 cols 1, 3) ────────────────────────────────────

abstract class ArrowKeyAction extends SingletonAction {
  abstract readonly direction: "up" | "down" | "enter";

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const { title } = renderArrowKey(bridge.state);
    await ev.action.setTitle(title);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    plog(`keyDown arrow:${this.direction} bridge=${bridge.state}`);
    const sent = bridge.send({ type: `arrow:${this.direction}` });
    if (!sent) {
      await ev.action.showAlert();
      return;
    }
    await ev.action.showOk();
  }
}

@action({ UUID: "com.nickboy.claudedeck.arrow-up" })
class ArrowUpAction extends ArrowKeyAction {
  readonly direction = "up" as const;
}

@action({ UUID: "com.nickboy.claudedeck.arrow-down" })
class ArrowDownAction extends ArrowKeyAction {
  readonly direction = "down" as const;
}

@action({ UUID: "com.nickboy.claudedeck.enter" })
class EnterAction extends ArrowKeyAction {
  readonly direction = "enter" as const;
}

// ─── Menu (key 15) ───────────────────────────────────────────────────

@action({ UUID: "com.nickboy.claudedeck.menu" })
class MenuAction extends SingletonAction {
  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const { title } = renderMenu({
      sessions: slotManager.size(),
      bridgeState: bridge.state,
      view: menuView,
    });
    await ev.action.setTitle(title);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    menuView = menuView === "default" ? "diag" : "default";
    const { title } = renderMenu({
      sessions: slotManager.size(),
      bridgeState: bridge.state,
      view: menuView,
    });
    await ev.action.setTitle(title);
  }
}

// ─── Instances + repaint helpers ─────────────────────────────────────

const placeholderAction = new PlaceholderAction();
const sessionSlotAction = new SessionSlotAction({
  bridge,
  manager: slotManager,
  getFocusedSessionId: () => focusedSessionId,
});
const permissionActions = [
  new PermissionYesAction(),
  new PermissionNoAction(),
  new PermissionAlwaysAction(),
];
const planUsageAction = new PlanUsageAction();
// Auto-cycles planMode every few seconds so the user can passively
// see both 5h and 7d allowances without pressing the key. Manual press
// in PlanUsageAction.onKeyDown still cycles immediately AND calls
// restart() so the user keeps their chosen metric for a full window.
const planAutoCycle = new PlanAutoCycle({
  advance: () => {
    const keys = planMetrics.map((m) => m.key);
    if (keys.length === 0) return;
    planMode = cyclePlanMode(keys, planMode);
    void repaintPlan();
  },
  metricCount: () => planMetrics.length,
});
const wisprFlowAction = new WisprFlowAction();
const arrowUpAction = new ArrowUpAction();
const arrowDownAction = new ArrowDownAction();
const enterAction = new EnterAction();
const menuAction = new MenuAction();

async function repaintPermissions(): Promise<void> {
  const target = currentPending();
  plog(
    `repaintPermissions focused=${focusedSessionId?.slice(0, 8) ?? "none"} target=${target?.sessionId.slice(0, 8) ?? "none"} tool=${target?.toolName ?? "-"} totalPending=${pendingBySession.size} bridge=${bridge.state}`,
  );
  for (const inst of permissionActions) {
    const { title } = renderPermissionKey(inst.kind, target, bridge.state);
    for (const visible of inst.actions) await visible.setTitle(title);
  }
}

async function repaintSlots(): Promise<void> {
  const details: string[] = [];
  for (const visible of sessionSlotAction.actions) {
    const key = visible as { coordinates?: { column: number; row: number } };
    const slot = slotFromCoordinates(key.coordinates);
    const session = slot === undefined ? undefined : slotManager.sessionAt(slot);
    const render = renderSessionSlot(session, focusedSessionId);
    await visible.setTitle(render.title);
    await (visible as { setImage: (url: string) => Promise<void> }).setImage(
      renderSessionSlotImage(render),
    );
    details.push(`[${slot}=${session ? `"${render.title}"` : "∅"}]`);
  }
  plog(
    `repaintSlots managerSize=${slotManager.size()} ${details.join("")} ids=${slotManager
      .list()
      .map((s) => s.sessionId.slice(0, 8))
      .join(",")}`,
  );
}

async function repaintPlan(): Promise<void> {
  const render = renderPlanUsage(planMetrics, planMode, planError);
  const image = renderPlanUsageImage(render);
  for (const visible of planUsageAction.actions) {
    await visible.setTitle(render.title);
    await (visible as { setImage: (url: string) => Promise<void> }).setImage(image);
  }
}

async function repaintMenu(): Promise<void> {
  const { title } = renderMenu({
    sessions: slotManager.size(),
    bridgeState: bridge.state,
    view: menuView,
  });
  for (const visible of menuAction.actions) await visible.setTitle(title);
}

async function repaintWisprFlow(): Promise<void> {
  const { title } = renderWisprFlow(bridge.state);
  for (const visible of wisprFlowAction.actions) await visible.setTitle(title);
}

// ─── Bridge subscriptions ────────────────────────────────────────────

bridge.on("state", async (state: BridgeState) => {
  const { title, highlight } = renderPlaceholder(state);
  for (const visible of placeholderAction.actions) {
    await visible.setTitle(title);
    if (highlight && "showOk" in visible) {
      await (visible as { showOk: () => Promise<void> }).showOk();
    }
  }
  // Row 2 keys carry a `!` prefix when the bridge is down so the user
  // can see presses won't flow through — repaint on every state flip.
  await repaintPermissions();
  await repaintMenu();
  await repaintWisprFlow();
});

bridge.on("event", async (event: WsEvent) => {
  plog(
    `event ${event.type} slots=${slotManager.size()} visible=${sessionSlotAction.actions.length}`,
  );
  switch (event.type) {
    case "daemon:ready": {
      // Treat this as "fresh start" — clear stale state so a daemon
      // restart doesn't leave us with sessions the new daemon process
      // doesn't know about. The daemon's `open` handler immediately
      // follows up with session:update events for everything in its
      // current store, so the slotManager will be repopulated with
      // the actual live set.
      slotManager.clear();
      pendingBySession.clear();
      focusedSessionId = undefined;
      await repaintSlots();
      await repaintPermissions();
      await repaintMenu();
      return;
    }
    case "session:update": {
      const session = (event as { session: SessionSnapshot }).session;
      // Filter: only sessions linked to a `claudedeck claude` running
      // in Ghostty get a slot. Unlinked sessions (Claude.app desktop
      // conversations) stay invisible to the Stream Deck — ClaudeDeck
      // is intentionally Ghostty-only by user preference.
      if (!session.linked) {
        if (slotManager.sessionAt(0) /* any non-undefined check */) {
          // No-op for unknown ids; slotManager.remove is idempotent.
        }
        slotManager.remove(session.sessionId);
        if (pendingBySession.delete(session.sessionId)) {
          await repaintPermissions();
        }
        if (session.sessionId === focusedSessionId) {
          focusedSessionId = undefined;
          await repaintPermissions();
        }
        await repaintSlots();
        await repaintMenu();
        return;
      }
      slotManager.upsert(session);
      // Snapshot's hasPendingPermission is authoritative: if the
      // daemon has cleared a permission (via WS respond, PostToolUse,
      // or timeout cleanup), the plugin's per-session queue must drop
      // it so the keys re-render idle.
      if (!session.hasPendingPermission && pendingBySession.has(session.sessionId)) {
        pendingBySession.delete(session.sessionId);
        await repaintPermissions();
      }
      await repaintSlots();
      await repaintMenu();
      return;
    }
    case "session:remove": {
      const sessionId = (event as { sessionId: string }).sessionId;
      slotManager.remove(sessionId);
      if (pendingBySession.delete(sessionId)) {
        await repaintPermissions();
      }
      if (sessionId === focusedSessionId) {
        focusedSessionId = undefined;
        await repaintPermissions();
      }
      await repaintSlots();
      await repaintMenu();
      return;
    }
    case "session:focus": {
      focusedSessionId = (event as { sessionId: string }).sessionId;
      // Focus change flips which pending (if any) Row 2 reflects.
      await repaintSlots();
      await repaintPermissions();
      return;
    }
    case "permission:pending": {
      const perm = event as {
        sessionId: string;
        permission: { toolName: string };
      };
      if (perm.sessionId && perm.permission?.toolName) {
        pendingBySession.set(perm.sessionId, { toolName: perm.permission.toolName });
        // Only auto-focus if the currently-focused session has no
        // pending of its own. Live-test feedback: "always steal
        // focus" caused external tools (e.g. a test-permission run
        // firing while real Claude had an active pending) to yank
        // Row 2 away mid-decision — user's next YES press resolved
        // the interloper instead of the Claude session they were
        // deciding on. The rejected alternative of "never steal"
        // starved test-permission; the CLI now sends an explicit
        // session:focus command to handle its own case.
        const focusedHasPending = focusedSessionId ? pendingBySession.has(focusedSessionId) : false;
        const preFocus = focusedSessionId;
        if (!focusedSessionId || !focusedHasPending) {
          focusedSessionId = perm.sessionId;
        }
        plog(
          `permission:pending incoming sid=${perm.sessionId.slice(0, 8)} tool=${perm.permission.toolName} preFocus=${preFocus?.slice(0, 8) ?? "none"} postFocus=${focusedSessionId?.slice(0, 8) ?? "none"} totalPending=${pendingBySession.size}`,
        );
        await repaintPermissions();
        await repaintSlots();
      }
      return;
    }
    case "permission:resolved": {
      const sid = (event as { sessionId: string }).sessionId;
      if (pendingBySession.delete(sid)) {
        await repaintPermissions();
      }
      return;
    }
    case "plan:update": {
      const snap = (event as { snapshot: PlanUsageSnapshot }).snapshot;
      planMetrics = snap.metrics;
      planError = undefined;
      await repaintPlan();
      return;
    }
    case "plan:error": {
      const reason = (event as { reason: string }).reason;
      planError = reason;
      await repaintPlan();
      return;
    }
  }
});

slotManager.on("evicted", (sessionId: string) => {
  if (focusedSessionId === sessionId) focusedSessionId = undefined;
  void repaintSlots();
  void repaintMenu();
});

// ─── Register + start ───────────────────────────────────────────────

streamDeck.actions.registerAction(placeholderAction);
streamDeck.actions.registerAction(sessionSlotAction);
for (const inst of permissionActions) streamDeck.actions.registerAction(inst);
streamDeck.actions.registerAction(planUsageAction);
streamDeck.actions.registerAction(wisprFlowAction);
streamDeck.actions.registerAction(arrowUpAction);
streamDeck.actions.registerAction(arrowDownAction);
streamDeck.actions.registerAction(enterAction);
streamDeck.actions.registerAction(menuAction);

// Profile ships in the .sdPlugin bundle as ClaudeDeck.streamDeckProfile
// and is imported on plugin install (declared in manifest.json's
// Profiles array). Users select it from the profile dropdown when
// they want it — no auto-switch, so a custom layout is respected.

// Start auto-cycling between 5h / 7d (and any future buckets) on the
// Plan Usage key. Self-suppresses when fewer than 2 metrics are known
// — the cycle only fires when there's actually something to flip to.
planAutoCycle.start();

bridge.start();
await streamDeck.connect();
