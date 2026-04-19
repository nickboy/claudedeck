import type { StateStore } from "./stateStore";
import type { PendingPermission, SessionState } from "./types";

export interface HookPayload {
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: unknown;
  [key: string]: unknown;
}

const DIRECT_STATE: Record<string, SessionState> = {
  UserPromptSubmit: "thinking",
  PostToolUse: "thinking",
  Stop: "done",
};

/**
 * Apply a Claude Code hook event to the state store. Pure function.
 *
 * Sessions auto-register on any observed event (except SessionEnd) so
 * the daemon picks up sessions that were already running when it
 * started. This closes the "mid-session sessions are invisible" hole
 * from Phase 1. Missing session_id payloads are ignored; unknown event
 * names are ignored for known sessions. Phase 1 fire-and-forget
 * semantics preserved — blocking permission round-trip deferred (see
 * docs/deferred.md §3).
 */
export function dispatchHook(event: string, payload: HookPayload, store: StateStore): void {
  const sessionId = payload.session_id;
  if (!sessionId) return;

  // SessionEnd is the one event where we must NOT auto-register: don't
  // create a session just to tear it down.
  if (event === "SessionEnd") {
    store.remove(sessionId);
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
        respond: () => {
          // Fire-and-forget in Phase 1. Real blocking respond arrives
          // when the plugin can actually answer (Phase 4). See
          // docs/deferred.md §3 for the re-enable plan.
        },
      };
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
