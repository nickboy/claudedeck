export type PermissionKind = "yes" | "no" | "always";

/**
 * Bridge state visible to renderers. Mirror of BridgeClient's public
 * `state` field. Kept as a local type so `actions/permission.ts`
 * stays free of SDK imports.
 */
export type PermissionBridgeState = "disconnected" | "connecting" | "connected";

export interface PendingPermissionTarget {
  sessionId: string;
  toolName: string;
}

export interface PermissionKeyRender {
  title: string;
  highlight: boolean;
}

const LABELS: Record<PermissionKind, string> = {
  yes: "YES",
  no: "NO",
  always: "ALL",
};

/**
 * Pure render fn. `pending` describes the session currently awaiting
 * a permission decision; undefined means no prompt is outstanding.
 * `bridgeState` signals whether the plugin↔daemon WS is live — if
 * not, the title gets a `!` prefix so the user can see at a glance
 * that pressing won't do anything. Without this indicator, the user
 * would press, see the Stream Deck's default green-ok feedback, and
 * assume Claude got the allow (see yes-button-bug.md Suspect A).
 */
export function renderPermissionKey(
  kind: PermissionKind,
  pending: PendingPermissionTarget | undefined,
  bridgeState: PermissionBridgeState = "connected",
): PermissionKeyRender {
  const label = LABELS[kind];
  const disconnectedPrefix = bridgeState === "connected" ? "" : "!";
  if (!pending) {
    return { title: `${disconnectedPrefix}${label}`, highlight: false };
  }
  const tag = pending.sessionId.length > 4 ? pending.sessionId.slice(-4) : pending.sessionId;
  return { title: `${disconnectedPrefix}${label}\n→ ${tag}`, highlight: true };
}

export const PERMISSION_DECISION: Record<PermissionKind, "allow" | "deny" | "ask"> = {
  yes: "allow",
  no: "deny",
  always: "allow",
};

/**
 * Pure policy for "which session's pending should Row 2 resolve when
 * the user presses YES/NO/ALL?"
 *
 * Order:
 *   1. Focused session's own pending.
 *   2. If exactly one pending is outstanding and nothing is focused
 *      on a pending, fall through to that single pending — avoids
 *      silently swallowing a press when only one decision exists.
 *   3. Otherwise undefined (multi-pending + ambiguous focus) — user
 *      must press a session slot to disambiguate.
 *
 * See `docs/2026-04-21-yes-button-bug.md` Suspect B.
 */
export function resolvePendingTarget(
  focusedSessionId: string | undefined,
  pendingBySession: ReadonlyMap<string, { toolName: string }>,
): PendingPermissionTarget | undefined {
  if (focusedSessionId) {
    const info = pendingBySession.get(focusedSessionId);
    if (info) return { sessionId: focusedSessionId, toolName: info.toolName };
  }
  if (pendingBySession.size === 1) {
    const entry = pendingBySession.entries().next().value;
    if (entry) {
      const [sessionId, info] = entry;
      return { sessionId, toolName: info.toolName };
    }
  }
  return undefined;
}
