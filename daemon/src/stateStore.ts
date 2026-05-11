import { EventEmitter } from "node:events";
import {
  type ContextUsage,
  MAX_SESSIONS,
  type PendingPermission,
  type PlanUsageSnapshot,
  type Session,
  type SessionSnapshot,
  type SessionState,
  type WsEvent,
} from "./types";

export interface StateStoreOptions {
  now: () => number;
  maxSessions?: number;
}

export interface RegisterInput {
  sessionId: string;
  cwd: string;
}

export interface UpdateInput {
  state?: SessionState;
  pendingPermission?: PendingPermission | null;
}

type Clock = () => number;

export class StateStore extends EventEmitter {
  private readonly sessions = new Map<string, Session>();
  private readonly now: Clock;
  private readonly cap: number;
  private focusedId?: string;
  // Per-session plan-usage snapshots from the Claude Code statusline
  // push channel. Claude Code caches `rate_limits` per session (captured
  // at session start), so different sessions report different snapshots
  // of the same account-level allowances. We keep them all and aggregate
  // at read time: see getAggregatedPlanSnapshot() for the math.
  //
  // lastStatuslineRateLimitsAt stamps the most recent push instant,
  // read by PlanUsagePoller to short-circuit its tick when the push
  // channel is fresh.
  private lastStatuslineRateLimitsAt = 0;
  private readonly perSessionPlanSnapshots = new Map<string, PlanUsageSnapshot>();

  constructor(opts: StateStoreOptions) {
    super();
    this.now = opts.now;
    this.cap = opts.maxSessions ?? MAX_SESSIONS;
  }

  register(input: RegisterInput): void {
    const existing = this.sessions.get(input.sessionId);
    const t = this.now();
    if (existing) {
      existing.lastActivityAt = t;
      this.sessions.delete(input.sessionId);
      this.sessions.set(input.sessionId, existing);
      this.emitEvent({ type: "session:update", session: snapshot(existing) });
      return;
    }
    if (this.sessions.size >= this.cap) {
      this.evictOldestInactive();
    }
    const session: Session = {
      sessionId: input.sessionId,
      cwd: input.cwd,
      state: "idle",
      startedAt: t,
      lastActivityAt: t,
    };
    this.sessions.set(input.sessionId, session);
    this.emitEvent({ type: "session:update", session: snapshot(session) });
  }

  update(sessionId: string, input: UpdateInput): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`unknown sessionId: ${sessionId}`);
    }
    if (input.state) session.state = input.state;
    if (input.pendingPermission === null) {
      session.pendingPermission = undefined;
    } else if (input.pendingPermission) {
      session.pendingPermission = input.pendingPermission;
    }
    session.lastActivityAt = this.now();

    this.emitEvent({ type: "session:update", session: snapshot(session) });

    if (input.pendingPermission) {
      this.emitEvent({
        type: "permission:pending",
        sessionId,
        permission: {
          toolName: input.pendingPermission.toolName,
          hookEventName: input.pendingPermission.hookEventName,
        },
      });
    }
  }

  remove(sessionId: string): void {
    if (!this.sessions.has(sessionId)) return;
    this.sessions.delete(sessionId);
    if (this.focusedId === sessionId) this.focusedId = undefined;
    this.emitEvent({ type: "session:remove", sessionId });
  }

  /**
   * Update the cached context-window snapshot for a session and
   * broadcast `session:update`. Called by the daemon HTTP server's
   * `POST /context/:sessionId` handler when Claude Code's statusline
   * fires (once per turn). Drops the call silently if the session is
   * unknown — statusline can fire for sessions the daemon never saw
   * (e.g. raw `claude` outside `claudedeck claude` wrapping).
   */
  setContextUsage(sessionId: string, usage: ContextUsage): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.contextUsage = usage;
    session.lastActivityAt = this.now();
    this.emitEvent({ type: "session:update", session: snapshot(session) });
  }

  /**
   * Record a plan-usage snapshot delivered via Claude Code's statusline
   * channel (per Claude turn) for the given session. Stamps
   * `lastStatuslineRateLimitsAt` for the poller's freshness gate to
   * read. Does not emit a session event — the daemon HTTP handler is
   * responsible for broadcasting the matching `plan:update` event over
   * WS itself (so the same event shape feeds the plugin whether the
   * snapshot came from this push channel or the fallback poller).
   *
   * Stores per-session because Claude Code caches `rate_limits` per
   * session (the JSON it pushes is whatever value it had cached when
   * the session started, NOT a fresh read). Different sessions
   * therefore report different snapshots of the same account-level
   * allowances. The aggregator in `getAggregatedPlanSnapshot()`
   * reconciles them.
   */
  recordStatuslineRateLimits(sessionId: string, snapshot: PlanUsageSnapshot): void {
    this.perSessionPlanSnapshots.set(sessionId, snapshot);
    this.lastStatuslineRateLimitsAt = this.now();
  }

  /**
   * Last instant — in `now()` units — that the statusline channel
   * delivered a parsable `rate_limits` snapshot. Zero when the daemon
   * has never received one. The poller compares against `now()` to
   * decide whether to skip its periodic API hit.
   */
  getLastStatuslineRateLimitsAt(): number {
    return this.lastStatuslineRateLimitsAt;
  }

  /**
   * Aggregate all per-session plan snapshots into one canonical view.
   *
   * Why aggregate: Claude Code caches `rate_limits` per-session. Each
   * session reports a snapshot frozen at its own start time. The same
   * account viewed from session A might show 12% while session B shows
   * 74% — both are "true" historical reads, but only one represents
   * the current state.
   *
   * Algorithm:
   *   1. Per metric `key`, find the *latest* `resetAt` (the most-recent
   *      window any session has seen). Snapshots with earlier `resetAt`
   *      are from already-elapsed windows — drop them.
   *   2. Within that latest window, take the MAX `percentUsed`. Usage
   *      monotonically increases within a window, so the maximum is the
   *      most current read.
   *
   * Returns null when no session has ever reported. `fetchedAt` is
   * stamped from the current clock so the plugin can age the display.
   */
  getAggregatedPlanSnapshot(): PlanUsageSnapshot | null {
    if (this.perSessionPlanSnapshots.size === 0) return null;
    // Collect all metrics keyed by their PlanMetricKey.
    const byKey = new Map<string, { latestResetAt: number; maxPercent: number; label: string }>();
    for (const snap of this.perSessionPlanSnapshots.values()) {
      for (const m of snap.metrics) {
        const existing = byKey.get(m.key);
        // Treat null resetAt as "older than any non-null" — when we
        // have a real timestamp from any session, prefer it.
        const incomingReset = m.resetAt ?? -1;
        if (!existing) {
          byKey.set(m.key, {
            latestResetAt: incomingReset,
            maxPercent: m.percentUsed,
            label: m.label,
          });
          continue;
        }
        if (incomingReset > existing.latestResetAt) {
          // Newer window supersedes — reset max.
          byKey.set(m.key, {
            latestResetAt: incomingReset,
            maxPercent: m.percentUsed,
            label: m.label,
          });
        } else if (incomingReset === existing.latestResetAt) {
          // Same window — take the more-recent read (higher %).
          if (m.percentUsed > existing.maxPercent) existing.maxPercent = m.percentUsed;
        }
        // else incoming is from an older window → ignore
      }
    }
    const metrics: PlanUsageSnapshot["metrics"] = Array.from(byKey.entries()).map(([key, v]) => ({
      key: key as PlanUsageSnapshot["metrics"][number]["key"],
      label: v.label,
      percentUsed: v.maxPercent,
      resetAt: v.latestResetAt === -1 ? null : v.latestResetAt,
    }));
    return { metrics, fetchedAt: this.now() };
  }

  focus(sessionId: string): void {
    if (!this.sessions.has(sessionId)) {
      throw new Error(`unknown sessionId: ${sessionId}`);
    }
    this.focusedId = sessionId;
    this.emitEvent({ type: "session:focus", sessionId });
  }

  getFocused(): string | undefined {
    return this.focusedId;
  }

  get(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  list(): SessionSnapshot[] {
    return Array.from(this.sessions.values()).map(snapshot);
  }

  private evictOldestInactive(): void {
    let oldestId: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const s of this.sessions.values()) {
      if (s.lastActivityAt < oldestAt) {
        oldestAt = s.lastActivityAt;
        oldestId = s.sessionId;
      }
    }
    if (oldestId) this.remove(oldestId);
  }

  private emitEvent(event: WsEvent): void {
    this.emit("event", event);
  }
}

function snapshot(s: Session): SessionSnapshot {
  return {
    sessionId: s.sessionId,
    cwd: s.cwd,
    state: s.state,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    hasPendingPermission: Boolean(s.pendingPermission),
    // Default to unlinked. server.ts is the only thing with the
    // pty-holder linkage info; it overwrites this field before any
    // session:update event leaves the daemon. The default keeps the
    // type safe for callers that touch the store directly (tests).
    linked: false,
    contextUsage: s.contextUsage,
  };
}
