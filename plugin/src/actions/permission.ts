export type PermissionKind = "yes" | "no" | "always";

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
 * Kept outside the SDK-bound action classes so it's trivially tested
 * without the @elgato/streamdeck runtime.
 */
export function renderPermissionKey(
  kind: PermissionKind,
  pending: PendingPermissionTarget | undefined,
): PermissionKeyRender {
  const label = LABELS[kind];
  if (!pending) return { title: label, highlight: false };
  const tag = pending.sessionId.length > 4 ? pending.sessionId.slice(-4) : pending.sessionId;
  return { title: `${label}\n→ ${tag}`, highlight: true };
}

export const PERMISSION_DECISION: Record<PermissionKind, "allow" | "deny" | "ask"> = {
  yes: "allow",
  no: "deny",
  always: "allow",
};
