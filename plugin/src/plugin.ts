import streamDeck, { action, SingletonAction, type WillAppearEvent } from "@elgato/streamdeck";
import { renderPlaceholder } from "./actions/placeholder";
import { BridgeClient, type BridgeState } from "./bridgeClient";

const bridge = new BridgeClient();

@action({ UUID: "com.nickboy.claudedeck.placeholder" })
class PlaceholderAction extends SingletonAction {
  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const { title } = renderPlaceholder(bridge.state);
    await ev.action.setTitle(title);
  }
}

const placeholderAction = new PlaceholderAction();

bridge.on("state", async (state: BridgeState) => {
  const { title, highlight } = renderPlaceholder(state);
  for (const visible of placeholderAction.actions) {
    await visible.setTitle(title);
    if (highlight && "showOk" in visible) {
      await (visible as { showOk: () => Promise<void> }).showOk();
    }
  }
});

streamDeck.actions.registerAction(placeholderAction);
bridge.start();
await streamDeck.connect();
