export type SessionState = "idle" | "thinking" | "tool" | "permission-pending" | "done" | "error";

export interface PendingPermission {
  toolName: string;
  toolInput: unknown;
  hookEventName: string;
  respond: (decision: PermissionDecision, reason?: string) => void;
}

export type PermissionDecision = "allow" | "deny" | "ask";

export interface Session {
  sessionId: string;
  cwd: string;
  state: SessionState;
  startedAt: number;
  lastActivityAt: number;
  pendingPermission?: PendingPermission;
}

export interface SessionSnapshot {
  sessionId: string;
  cwd: string;
  state: SessionState;
  startedAt: number;
  lastActivityAt: number;
  hasPendingPermission: boolean;
}

export interface PendingPermissionSnapshot {
  toolName: string;
  hookEventName: string;
}

export type PlanMetricKey =
  | "session5h"
  | "weeklyAll"
  | "weeklySonnet"
  | "weeklyDesign"
  | "dailyRoutines";

export interface PlanMetric {
  key: PlanMetricKey;
  /** Human label, e.g. "5h session". */
  label: string;
  /** 0–100. */
  percentUsed: number;
  /** Unix ms when the allowance resets, or null if not applicable. */
  resetAt: number | null;
  detail?: string;
}

export interface PlanUsageSnapshot {
  metrics: PlanMetric[];
  fetchedAt: number;
}

export type WsEvent =
  | { type: "session:update"; session: SessionSnapshot }
  | { type: "session:remove"; sessionId: string }
  | { type: "session:focus"; sessionId: string }
  | {
      type: "permission:pending";
      sessionId: string;
      permission: PendingPermissionSnapshot;
    }
  | {
      type: "permission:resolved";
      sessionId: string;
      decision: PermissionDecision;
    }
  | { type: "daemon:ready"; version: string }
  | { type: "plan:update"; snapshot: PlanUsageSnapshot }
  | { type: "plan:error"; reason: string };

export type WsCommand =
  | { type: "session:focus"; sessionId: string }
  | {
      type: "permission:respond";
      sessionId: string;
      decision: PermissionDecision;
      reason?: string;
    };

export const MAX_SESSIONS = 10;
