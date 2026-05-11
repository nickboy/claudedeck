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
  // Last-received plan-usage snapshot from the Claude Code statusline
  // push channel (per turn), plus the timestamp it arrived. The
  // PlanUsagePoller reads `lastStatuslineRateLimitsAt` to short-circuit
  // its tick when the push channel is fresh — avoiding wasted polls of
  // the rate-limited `/api/oauth/usage` endpoint while a Claude session
  // is active. Zero means "never seen".
  private lastStatuslineRateLimitsAt = 0;
  private latestPlanSnapshot: PlanUsageSnapshot | null = null;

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
   * channel (per Claude turn). Stamps `lastStatuslineRateLimitsAt` for
   * the poller's freshness gate to read. Does not emit a session event —
   * the daemon HTTP handler is responsible for broadcasting the matching
   * `plan:update` event over WS itself (so the same event shape feeds
   * the plugin whether the snapshot came from this push channel or the
   * fallback poller).
   */
  recordStatuslineRateLimits(snapshot: PlanUsageSnapshot): void {
    this.latestPlanSnapshot = snapshot;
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

  /** The most recent plan-usage snapshot from the statusline channel,
   * or `null` if none has ever arrived. */
  getLatestPlanSnapshot(): PlanUsageSnapshot | null {
    return this.latestPlanSnapshot;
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
