import type { ServerWebSocket } from "bun";
import { dispatchHook } from "./hookDispatch";
import type { StateStore } from "./stateStore";
import type { PermissionDecision, WsCommand, WsEvent } from "./types";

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
   * returns immediately.
   *
   * Default 590s — 10s under Claude Code's own 600s hook timeout
   * (verified on 2026-04-21 at code.claude.com/docs/en/hooks-guide).
   * That buys the user the FULL window Claude itself would wait,
   * so a physical key press within 10 minutes always reaches Claude
   * before Claude falls through to its own terminal permission
   * prompt. Earlier iterations (5 / 20 / 60 / 300s) had user's
   * presses landing after OUR timeout but while Claude was still
   * waiting — late presses cleared plugin state but couldn't undo
   * Claude's fall-through.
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
  // Per-session PTY-holder registry. Populated when a `claudedeck
  // claude` process sends `pty-holder:register` over its WS. Keyed by
  // the ServerWebSocket so we can clean up on disconnect. Used to
  // find a matching holder when a plugin `permission:respond` arrives
  // so we can ALSO fire a `pty-write` into the local Claude PTY
  // (belt-and-suspenders alongside the hookSpecificOutput response).
  const ptyHolders = new Map<ServerWebSocket<WsData>, { cwd: string; pid: number }>();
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
          return await handlePreToolUse(payload, store, opts.permissionTimeoutMs ?? 590_000);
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
        let cmd: WsCommand;
        try {
          cmd = JSON.parse(typeof message === "string" ? message : message.toString()) as WsCommand;
        } catch {
          return;
        }

        // PTY-holder registration: a `claudedeck claude` process
        // announcing it wraps claude in a PTY for this cwd/pid.
        if (cmd.type === "pty-holder:register") {
          ptyHolders.set(ws, { cwd: cmd.cwd, pid: cmd.pid });
          console.log(`ws-cmd pty-holder:register id=${ws.data.id} cwd=${cmd.cwd} pid=${cmd.pid}`);
          return;
        }

        // Plugin permission:respond — run existing logic (writes the
        // hookSpecificOutput body to the held HTTP response), THEN
        // additionally route a `pty-write` to any PTY holder whose
        // cwd matches the target session's cwd. The two paths race;
        // whichever Claude acts on first wins. If Claude's still
        // waiting on the hook, the hookSpecificOutput wins. If
        // Claude already fell through to a terminal y/n prompt, the
        // pty-write wins (Claude receives "1\r" as user keystroke).
        if (cmd.type === "permission:respond") {
          handleCommand(cmd, store);
          routePtyWrite(cmd, store, ptyHolders);
          return;
        }

        handleCommand(cmd, store);
      },
      close(ws) {
        sockets.delete(ws);
        ptyHolders.delete(ws);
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

/**
 * Map a plugin permission decision to the keystroke Claude's
 * terminal prompt expects. Claude's PreToolUse prompt is:
 *
 *   > 1. Yes
 *     2. Yes, allow <tool> from this project
 *     3. No
 *
 * - allow → "1" (select Yes, proceed once)
 * - deny  → "3" (select No, block)
 * - ask   → no write (let Claude handle the prompt normally)
 *
 * Phase 1 limitation: ALWAYS (plugin key 13) currently arrives here
 * as decision="allow" too, same as YES. Both write "1\r" — works
 * but doesn't get Claude to add the tool to its allow-list for
 * future calls. Phase 2 will add a separate decision kind so
 * ALWAYS can write "2\r".
 */
function decisionToKeystroke(decision: PermissionDecision): string | null {
  switch (decision) {
    case "allow":
      return "1\r";
    case "deny":
      return "3\r";
    case "ask":
      return null;
    default:
      return null;
  }
}

/**
 * Belt-and-suspenders: when a plugin permission:respond arrives,
 * find a matching PTY holder for the target session and forward the
 * keystroke. The daemon's hookSpecificOutput path already handles
 * the "Claude still waiting on hook" case; this path handles the
 * "Claude already fell through to terminal y/n" case. Exactly one of
 * them is Claude's actual input path at any given moment, but we
 * can't reliably detect which — so we fire both.
 *
 * Matching by cwd: bridge registration carries the cwd it was
 * started in. Hook payload also carries cwd. If multiple PTY
 * holders match (two `claudedeck claude` in the same folder),
 * send to all — unlikely to be a real scenario and "all get
 * the same keystroke" is harmless in practice.
 */
function routePtyWrite(
  cmd: { sessionId: string; decision: PermissionDecision },
  store: StateStore,
  ptyHolders: Map<ServerWebSocket<WsData>, { cwd: string; pid: number }>,
): void {
  const data = decisionToKeystroke(cmd.decision);
  if (!data) return;

  const session = store.get(cmd.sessionId);
  if (!session) return;
  const targetCwd = session.cwd;
  if (!targetCwd) return;

  let sent = 0;
  for (const [ws, meta] of ptyHolders.entries()) {
    if (meta.cwd !== targetCwd) continue;
    const event: WsEvent = { type: "pty-write", sessionId: cmd.sessionId, data };
    try {
      ws.send(JSON.stringify(event));
      sent++;
    } catch {
      // holder disconnected mid-send; cleanup handled by close handler
    }
  }
  if (sent > 0) {
    console.log(
      `pty-write sid=${cmd.sessionId.slice(0, 8)} decision=${cmd.decision} holders=${sent} cwd=${targetCwd}`,
    );
  }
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
