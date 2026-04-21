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
   * How long a PreToolUse hook waits for a plugin `permission:respond`
   * before falling back to an empty body. Only applies when the
   * plugin is actually connected; with no subscribers the hook
   * returns immediately. Default 5 min (300s).
   *
   * Sizing rationale (verified against code.claude.com/docs/en/hooks-guide
   * on 2026-04-21): Claude Code's OWN per-hook timeout is 10 min
   * (600s) by default. Staying comfortably under that means our
   * response body (with or without `hookSpecificOutput`) ALWAYS
   * arrives before Claude gives up, so a physical key press is
   * never wasted by a race with Claude's fallback.
   *
   * Nick's earlier hypothesis that Claude "times out at 60s and
   * shows y/n in the terminal" was wrong on both counts:
   *   1. Claude's default is 600s, not 60s.
   *   2. On hook timeout, Claude treats it as a non-blocking error
   *      (tool proceeds with a log notice), NOT a fallback to the
   *      y/n prompt.
   * The y/n prompt Nick saw was because our daemon returned
   * `{received:true}` with no `permissionDecision` — which made
   * Claude fall through to its own permission rules (prompt user
   * for tools not on the allowlist).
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

        // Gate PreToolUse on the Stream Deck plugin — but only when
        // it's actually connected. With zero subscribers we'd block
        // pointlessly; with at least one, hold the hook open briefly
        // so a physical key press can flow back as allow/deny. Timeout
        // body is empty (no hookSpecificOutput) so Claude falls
        // through to its allow-list rather than prompting the user in
        // the terminal. Every other event stays fire-and-forget.
        if (event === "PreToolUse" && sockets.size > 0) {
          return await handlePreToolUse(payload, store, opts.permissionTimeoutMs ?? 300_000);
        }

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
        // Replay pending permissions for sessions whose PreToolUse
        // arrived during a plugin disconnect window. Without this,
        // the plugin sees `hasPendingPermission=true` on a session:update
        // snapshot but has no `toolName` (which only came via the
        // original permission:pending event) — so Row 2 never lights up
        // for that session and the user's press has no target.
        for (const sessionId of store.list().map((s) => s.sessionId)) {
          const full = store.get(sessionId);
          if (full?.pendingPermission) {
            ws.send(
              JSON.stringify({
                type: "permission:pending",
                sessionId,
                permission: {
                  toolName: full.pendingPermission.toolName,
                  hookEventName: full.pendingPermission.hookEventName,
                },
              }),
            );
          }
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
      // pendingPermission.respond is the closure that writes the
      // hookSpecificOutput body into the still-open HTTP response
      // (see handlePreToolUse below). When Claude reads the response
      // body, it treats it as the permission verdict for this tool
      // call. Timing-out-but-still-respond is a no-op because the
      // timer's finalise() set `resolved = true` first.
      session.pendingPermission.respond(cmd.decision, cmd.reason);
      // Reset state to "thinking" regardless of decision. If Claude
      // goes on to run the tool (allow), PostToolUse will overwrite
      // this — idempotent. If Claude denies, state should revert
      // from the red "permission-pending" swatch rather than stay
      // stuck red until the next prompt.
      store.update(cmd.sessionId, { pendingPermission: null, state: "thinking" });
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
    const sessionId = typeof payload.session_id === "string" ? payload.session_id : undefined;
    const finalise = (body: Record<string, unknown>): void => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(Response.json(body));
    };

    // Empty body on timeout — NOT `hookSpecificOutput: {..."ask"}`.
    // Returning "ask" would force Claude to prompt the user in the
    // terminal for every tool call (worst UX). Empty `{received:true}`
    // lets Claude fall through to its own allow-list, so a missed
    // key press just means Claude resolves via its existing rules.
    //
    // Clear BOTH pendingPermission AND state. Without resetting state
    // back to "thinking", the session stays red on the Stream Deck
    // long after the permission expired, because slot color reads
    // from session.state, not pendingPermission. "thinking" is the
    // safe fallback: if Claude then allows via its allowlist and
    // runs the tool, PostToolUse re-sets state appropriately.
    const timer = setTimeout(() => {
      finalise({ received: true });
      if (sessionId && store.get(sessionId)?.pendingPermission) {
        store.update(sessionId, { pendingPermission: null, state: "thinking" });
      }
    }, timeoutMs);

    try {
      dispatchHook("PreToolUse", payload, store, finalise);
    } catch {
      finalise({ received: true });
    }
  });
}
