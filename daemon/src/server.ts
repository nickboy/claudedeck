import type { ServerWebSocket } from "bun";
import { dispatchHook } from "./hookDispatch";
import type { StateStore } from "./stateStore";
import type { WsCommand, WsEvent } from "./types";

export interface ServerOptions {
  host: string;
  /** Pass 0 to let the OS pick a free port (useful in tests). */
  port: number;
  store: StateStore;
  version?: string;
}

export interface DaemonServer {
  port: number;
  close: () => Promise<void>;
  /**
   * Send an event to every connected WebSocket subscriber. Exposed so
   * ancillary producers (e.g. PlanUsagePoller) can publish without going
   * through the stateStore.
   */
  broadcast: (event: WsEvent) => void;
}

interface WsData {
  id: number;
}

export async function startServer(opts: ServerOptions): Promise<DaemonServer> {
  const { store } = opts;
  const version = opts.version ?? "0.0.0";
  const sockets = new Set<ServerWebSocket<WsData>>();
  let nextWsId = 1;

  const broadcast = (event: WsEvent): void => {
    const line = JSON.stringify(event);
    for (const ws of sockets) ws.send(line);
  };

  store.on("event", (event: WsEvent) => broadcast(event));

  const server = Bun.serve<WsData, never>({
    hostname: opts.host,
    port: opts.port,

    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/ws") {
        const upgraded = srv.upgrade(req, { data: { id: nextWsId++ } });
        if (upgraded) return undefined;
        return new Response("websocket upgrade failed", { status: 400 });
      }

      if (path === "/health" && req.method === "GET") {
        return Response.json({ ok: true, sessions: store.list().length });
      }

      if (path.startsWith("/hooks/")) {
        if (req.method !== "POST") {
          return new Response("method not allowed", { status: 405 });
        }
        const event = decodeURIComponent(path.slice("/hooks/".length));
        let payload: Record<string, unknown>;
        try {
          payload = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json({ error: "invalid JSON" }, { status: 400 });
        }

        const sid = typeof payload.session_id === "string" ? payload.session_id : "?";
        console.log(`hook ${event} session=${sid.slice(0, 8)} subs=${sockets.size}`);

        // Fire-and-forget for EVERY hook event, including PreToolUse.
        // Matches puritysb/AgentDeck's proven design. Daemon observes
        // and broadcasts, but never holds Claude waiting. Any permission
        // response via Stream Deck is best-effort: if plugin responds
        // fast enough the decision arrives via WS, otherwise Claude
        // falls through to its own allow-list rules. Blocking hooks
        // were the cause of spurious terminal permission prompts.
        try {
          dispatchHook(event, payload, store);
        } catch {
          // Swallow so a bad payload never crashes the daemon.
        }
        return Response.json({ received: true });
      }

      return new Response("not found", { status: 404 });
    },

    websocket: {
      open(ws) {
        sockets.add(ws);
        console.log(`ws open id=${ws.data.id} (${sockets.size} total)`);
        const ready: WsEvent = { type: "daemon:ready", version };
        ws.send(JSON.stringify(ready));
        for (const session of store.list()) {
          ws.send(JSON.stringify({ type: "session:update", session }));
        }
      },
      message(ws, message) {
        void ws; // referenced for handler contract
        let cmd: WsCommand;
        try {
          cmd = JSON.parse(typeof message === "string" ? message : message.toString()) as WsCommand;
        } catch {
          return;
        }
        handleCommand(cmd, store);
      },
      close(ws) {
        sockets.delete(ws);
        console.log(`ws close id=${ws.data.id} (${sockets.size} remaining)`);
      },
    },
  });

  const port = server.port;
  if (port === undefined) {
    throw new Error("Bun.serve did not return a port");
  }

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.stop(true);
        resolve();
      }),
    broadcast,
  };
}

function handleCommand(cmd: WsCommand, store: StateStore): void {
  switch (cmd.type) {
    case "session:focus":
      if (store.get(cmd.sessionId)) store.focus(cmd.sessionId);
      return;
    case "permission:respond": {
      const session = store.get(cmd.sessionId);
      const hasPending = !!session?.pendingPermission;
      console.log(
        `ws-cmd permission:respond sid=${cmd.sessionId.slice(0, 8)} decision=${cmd.decision} hasPending=${hasPending}`,
      );
      if (!session?.pendingPermission) return;
      // Best-effort: plugin presses register as observed decisions but
      // don't flow back to Claude via the (already-closed) hook
      // response. Claude resolves permission via its own allow-list
      // rules. See docs/deferred.md §3 for the rationale.
      session.pendingPermission.respond(cmd.decision, cmd.reason);
      store.update(cmd.sessionId, { pendingPermission: null });
      return;
    }
  }
}
