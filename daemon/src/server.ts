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
  /**
   * How long a PreToolUse hook will wait for a `permission:respond`
   * command over WebSocket before auto-replying with `ask`. Shorten in
   * tests; default 30s in production. See docs/plans Phase 4.
   */
  permissionTimeoutMs?: number;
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

        if (event === "PreToolUse") {
          return await handlePreToolUse(payload, store, opts.permissionTimeoutMs ?? 30_000);
        }

        try {
          dispatchHook(event, payload, store);
        } catch {
          // Swallow so a bad payload never crashes the daemon. The logger
          // module will capture these once it lands.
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
      session.pendingPermission.respond(cmd.decision, cmd.reason);
      // Callback writes the hookSpecificOutput body through the HTTP
      // response (see handlePreToolUse below). Clear pending state so
      // the UI reflects resolution.
      store.update(cmd.sessionId, { pendingPermission: null });
      return;
    }
  }
}

async function handlePreToolUse(
  payload: Record<string, unknown>,
  store: StateStore,
  timeoutMs: number,
): Promise<Response> {
  return new Promise<Response>((resolve) => {
    let resolved = false;
    const finalise = (body: Record<string, unknown>): void => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(Response.json(body));
    };

    const timer = setTimeout(() => {
      finalise({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: `daemon timeout (no responder in ${timeoutMs}ms)`,
        },
      });
    }, timeoutMs);

    try {
      dispatchHook("PreToolUse", payload, store, finalise);
    } catch {
      finalise({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: "daemon error during dispatch",
        },
      });
    }
  });
}
