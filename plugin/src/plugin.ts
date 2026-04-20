import streamDeck, {
  type KeyDownEvent,
  SingletonAction,
  type WillAppearEvent,
  action,
} from "@elgato/streamdeck";
import {
  PERMISSION_DECISION,
  type PendingPermissionTarget,
  type PermissionKind,
  renderPermissionKey,
} from "./actions/permission";
import { renderPlaceholder } from "./actions/placeholder";
import { BridgeClient, type BridgeState } from "./bridgeClient";

const bridge = new BridgeClient();

// Module-level pending-permission target. Updated by bridge events and
// consumed by the three permission actions on their next render cycle.
let pendingTarget: PendingPermissionTarget | undefined;

@action({ UUID: "com.nickboy.claudedeck.placeholder" })
class PlaceholderAction extends SingletonAction {
  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const { title } = renderPlaceholder(bridge.state);
    await ev.action.setTitle(title);
  }
}

abstract class PermissionAction extends SingletonAction {
  abstract readonly kind: PermissionKind;

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const { title } = renderPermissionKey(this.kind, pendingTarget);
    await ev.action.setTitle(title);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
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

const placeholderAction = new PlaceholderAction();
const permissionActions = [
  new PermissionYesAction(),
  new PermissionNoAction(),
  new PermissionAlwaysAction(),
];

async function repaintPermissions(): Promise<void> {
  for (const inst of permissionActions) {
    const { title } = renderPermissionKey(inst.kind, pendingTarget);
    for (const visible of inst.actions) await visible.setTitle(title);
  }
}

bridge.on("state", async (state: BridgeState) => {
  const { title, highlight } = renderPlaceholder(state);
  for (const visible of placeholderAction.actions) {
    await visible.setTitle(title);
    if (highlight && "showOk" in visible) {
      await (visible as { showOk: () => Promise<void> }).showOk();
    }
  }
});

bridge.on(
  "event",
  async (evt: { type?: string; sessionId?: string; permission?: { toolName?: string } }) => {
    if (evt.type === "permission:pending" && evt.sessionId && evt.permission?.toolName) {
      pendingTarget = { sessionId: evt.sessionId, toolName: evt.permission.toolName };
      await repaintPermissions();
    } else if (evt.type === "permission:resolved" || evt.type === "session:remove") {
      if (!evt.sessionId || evt.sessionId === pendingTarget?.sessionId) {
        pendingTarget = undefined;
        await repaintPermissions();
      }
    }
  },
);

streamDeck.actions.registerAction(placeholderAction);
for (const inst of permissionActions) streamDeck.actions.registerAction(inst);
bridge.start();
await streamDeck.connect();
