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

import streamDeck, {
  type KeyDownEvent,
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
import { type MenuView, renderMenu } from "./actions/menu";
import {
  PERMISSION_DECISION,
  type PendingPermissionTarget,
  type PermissionKind,
  renderPermissionKey,
} from "./actions/permission";
import { renderPlaceholder } from "./actions/placeholder";
import { cyclePlanMode, renderPlanUsage } from "./actions/planUsage";
import {
  SessionSlotAction,
  renderSessionSlot,
  renderSessionSlotImage,
  slotFromCoordinates,
} from "./actions/sessionSlot";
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
let pendingTarget: PendingPermissionTarget | undefined;
let planMetrics: PlanMetric[] = [];
let planMode: PlanMetricKey = "fiveHour";
let planError: string | undefined;
let menuView: MenuView = "default";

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
    const { title } = renderPermissionKey(this.kind, pendingTarget);
    await ev.action.setTitle(title);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    plog(
      `keyDown permission.${this.kind} pending=${pendingTarget?.sessionId.slice(0, 8) ?? "none"}`,
    );
    if (!pendingTarget) return;
    bridge.send({
      type: "permission:respond",
      sessionId: pendingTarget.sessionId,
      decision: PERMISSION_DECISION[this.kind],
    });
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
    const { title } = renderPlanUsage(planMetrics, planMode, planError);
    await ev.action.setTitle(title);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    const keys = planMetrics.map((m) => m.key);
    if (keys.length === 0) return;
    planMode = cyclePlanMode(keys, planMode);
    await ev.action.setTitle(renderPlanUsage(planMetrics, planMode, planError).title);
  }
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
const menuAction = new MenuAction();

async function repaintPermissions(): Promise<void> {
  for (const inst of permissionActions) {
    const { title } = renderPermissionKey(inst.kind, pendingTarget);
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
  const { title } = renderPlanUsage(planMetrics, planMode, planError);
  for (const visible of planUsageAction.actions) await visible.setTitle(title);
}

async function repaintMenu(): Promise<void> {
  const { title } = renderMenu({
    sessions: slotManager.size(),
    bridgeState: bridge.state,
    view: menuView,
  });
  for (const visible of menuAction.actions) await visible.setTitle(title);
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
  await repaintMenu();
});

bridge.on("event", async (event: WsEvent) => {
  plog(
    `event ${event.type} slots=${slotManager.size()} visible=${sessionSlotAction.actions.length}`,
  );
  switch (event.type) {
    case "session:update": {
      const session = (event as { session: SessionSnapshot }).session;
      slotManager.upsert(session);
      await repaintSlots();
      await repaintMenu();
      return;
    }
    case "session:remove": {
      const sessionId = (event as { sessionId: string }).sessionId;
      slotManager.remove(sessionId);
      if (sessionId === pendingTarget?.sessionId) {
        pendingTarget = undefined;
        await repaintPermissions();
      }
      if (sessionId === focusedSessionId) focusedSessionId = undefined;
      await repaintSlots();
      await repaintMenu();
      return;
    }
    case "session:focus": {
      focusedSessionId = (event as { sessionId: string }).sessionId;
      await repaintSlots();
      return;
    }
    case "permission:pending": {
      const perm = event as {
        sessionId: string;
        permission: { toolName: string };
      };
      if (perm.sessionId && perm.permission?.toolName) {
        pendingTarget = {
          sessionId: perm.sessionId,
          toolName: perm.permission.toolName,
        };
        await repaintPermissions();
      }
      return;
    }
    case "permission:resolved": {
      pendingTarget = undefined;
      await repaintPermissions();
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
streamDeck.actions.registerAction(menuAction);

// Profile ships in the .sdPlugin bundle as ClaudeDeck.streamDeckProfile
// and is imported on plugin install (declared in manifest.json's
// Profiles array). Users select it from the profile dropdown when
// they want it — no auto-switch, so a custom layout is respected.

bridge.start();
await streamDeck.connect();
