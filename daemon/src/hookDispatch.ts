import type { StateStore } from "./stateStore";
import type { PendingPermission, PermissionDecision, SessionState } from "./types";

export interface HookPayload {
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: unknown;
  [key: string]: unknown;
}

/**
 * Callback invoked by the daemon's HTTP-hook handler so the PreToolUse
 * responder can resolve the still-open HTTP response with a
 * hook-specific output JSON body. Supplied by `server.ts`; unit tests
 * pass a spy.
 */
export type HookRespond = (body: Record<string, unknown>) => void;

const DIRECT_STATE: Record<string, SessionState> = {
  UserPromptSubmit: "thinking",
  PostToolUse: "thinking",
  Stop: "done",
};

function permissionResponseBody(
  decision: PermissionDecision,
  reason?: string,
): Record<string, unknown> {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      permissionDecisionReason: reason ?? `Stream Deck ${decision}`,
    },
  };
}

/**
 * Apply a Claude Code hook event to the state store. Pure function.
 *
 * Sessions auto-register on any observed event (except SessionEnd) so
 * the daemon picks up sessions that were already running when it
 * started. Missing session_id payloads are ignored; unknown event
 * names are ignored for known sessions.
 *
 * `respond` is optional. When present (Phase 4+ flow), PreToolUse
 * wires a real callback that writes the hookSpecificOutput body back
 * through the HTTP response. When absent (tests / non-PreToolUse
 * events), a no-op stub is used.
 */
export function dispatchHook(
  event: string,
  payload: HookPayload,
  store: StateStore,
  respond?: HookRespond,
): void {
  const sessionId = payload.session_id;
  if (!sessionId) return;

  // SessionEnd: mark the session done but DO NOT remove it. Claude
  // Code fires this hook in scenarios that don't actually terminate
  // the session (idle, /clear, transient subcommands), and removing
  // would make the slot vanish from the Stream Deck even though the
  // session is still typeable. If it really did end, the slot dims
  // (state=done) which is enough signal; if claude is still alive,
  // the next hook (UserPromptSubmit, PreToolUse, …) flips the state
  // back to thinking/tool naturally. Skip auto-registration: only
  // mark done for sessions we already know about.
  if (event === "SessionEnd") {
    if (store.get(sessionId)) {
      store.update(sessionId, { state: "done", pendingPermission: null });
    }
    return;
  }

  // Everything else: ensure we have a session to write to. `register` is
  // idempotent — re-registering an existing session just bumps
  // lastActivityAt, which is what we want anyway.
  if (!store.get(sessionId)) {
    store.register({
      sessionId,
      cwd: typeof payload.cwd === "string" ? payload.cwd : "",
    });
  }

  switch (event) {
    case "SessionStart":
      // Already handled by the auto-register above.
      return;

    case "PreToolUse": {
      const pendingPermission: PendingPermission = {
        toolName: typeof payload.tool_name === "string" ? payload.tool_name : "",
        toolInput: payload.tool_input,
        hookEventName: "PreToolUse",
        respond: respond
          ? (decision: PermissionDecision, reason?: string) =>
              respond(permissionResponseBody(decision, reason))
          : () => {
              // Legacy fire-and-forget (Phase 1 / tests without
              // responder). Kept so code paths that don't opt-in to
              // blocking semantics still work.
            },
      };
      // `tool` (amber), not `permission-pending` (red). A PreToolUse
      // fires for every single tool call — even ones Claude is about
      // to allow immediately via its own allow-list. Turning the slot
      // red for every call was causing "slot flashes red constantly
      // during normal operation" (Nick's feedback 2026-04-20). Amber
      // signals "tool in progress"; the red `permission-pending` state
      // is reserved for a future escalation when a pending has been
      // unresolved past a threshold (not yet implemented). Meanwhile,
      // Row 2 keys still show the session code + tool name whenever
      // a pending is active, so user attention is still drawn
      // through titles, just not via slot colour noise.
      store.update(sessionId, { state: "tool", pendingPermission });
      return;
    }

    case "PostToolUse": {
      store.update(sessionId, { state: "thinking", pendingPermission: null });
      return;
    }

    case "Notification": {
      store.update(sessionId, {});
      return;
    }

    default: {
      const mapped = DIRECT_STATE[event];
      if (mapped) {
        store.update(sessionId, { state: mapped });
      }
    }
  }
}
