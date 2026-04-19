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
 * Apply a Claude Code hook event to the state store. Pure function:
 * unknown events, missing session_id, and hooks for unknown sessions
 * are all no-ops by design (Phase 1 fire-and-forget semantics).
 * Blocking permission round-trip is deferred (see docs/deferred.md §3).
 */
export function dispatchHook(event: string, payload: HookPayload, store: StateStore): void {
  const sessionId = payload.session_id;
  if (!sessionId) return;

  switch (event) {
    case "SessionStart":
      store.register({ sessionId, cwd: payload.cwd ?? "" });
      return;

    case "SessionEnd":
      store.remove(sessionId);
      return;

    case "PreToolUse": {
      if (!store.get(sessionId)) return;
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
      if (!store.get(sessionId)) return;
      store.update(sessionId, { state: "thinking", pendingPermission: null });
      return;
    }

    case "Notification": {
      if (!store.get(sessionId)) return;
      store.update(sessionId, {});
      return;
    }

    default: {
      const mapped = DIRECT_STATE[event];
      if (mapped && store.get(sessionId)) {
        store.update(sessionId, { state: mapped });
      }
    }
  }
}
