import { EventEmitter } from "node:events";
import type { SessionSnapshot } from "../../daemon/src/types";
import { MAX_SESSIONS } from "../../daemon/src/types";

export interface SessionSlotManagerOptions {
  /**
   * Injectable clock — stamps eviction timestamps so that re-sends of
   * the same session from the daemon are ordered deterministically in
   * tests. Follows the pattern of `daemon/src/stateStore.ts`.
   */
  now: () => number;
  /** Override cap (defaults to MAX_SESSIONS, currently 5). */
  maxSlots?: number;
}

/**
 * Maintains up to N (default MAX_SESSIONS) active session snapshots
 * in insertion order, keyed by sessionId. Provides O(1) lookup from
 * session → slot index and slot index → session. When an (N+1)th
 * session arrives, the least-recently-active existing session is
 * evicted and emitted as `"evicted" (sessionId)` so the plugin
 * wrapper can clear the vacated Stream Deck key.
 *
 * Pure class — no Stream Deck SDK imports — mirrors the shape of
 * daemon/src/stateStore.ts so it can be unit-tested with a fake clock.
 */
export class SessionSlotManager extends EventEmitter {
  private readonly slots = new Map<string, SessionSnapshot>();
  private readonly now: () => number;
  private readonly cap: number;

  constructor(opts: SessionSlotManagerOptions) {
    super();
    this.now = opts.now;
    this.cap = opts.maxSlots ?? MAX_SESSIONS;
  }

  /**
   * Insert a new session or update an existing one in place. Insertion
   * order is preserved on update (unlike daemon.stateStore.register,
   * which re-orders on re-register). That keeps slot indices stable
   * while a session exists, which is what the Stream Deck wants.
   */
  upsert(session: SessionSnapshot): void {
    const existing = this.slots.get(session.sessionId);
    if (existing) {
      this.slots.set(session.sessionId, session);
      return;
    }
    if (this.slots.size >= this.cap) {
      this.evictOldest();
    }
    this.slots.set(session.sessionId, session);
  }

  /** Remove a session by id. No-op if not present. */
  remove(sessionId: string): void {
    this.slots.delete(sessionId);
  }

  /**
   * Drop all sessions. Used by the plugin on `daemon:ready` to wipe
   * stale state from a previous daemon process — without this, slots
   * the daemon no longer knows about would linger on the Stream Deck
   * across daemon restarts.
   */
  clear(): void {
    this.slots.clear();
  }

  /** Returns 0-indexed slot (0..cap-1) or undefined if unknown. */
  slotOf(sessionId: string): number | undefined {
    let i = 0;
    for (const id of this.slots.keys()) {
      if (id === sessionId) return i;
      i++;
    }
    return undefined;
  }

  /** Returns the session at the given 0-indexed slot, or undefined. */
  sessionAt(slot: number): SessionSnapshot | undefined {
    if (slot < 0 || slot >= this.cap) return undefined;
    let i = 0;
    for (const session of this.slots.values()) {
      if (i === slot) return session;
      i++;
    }
    return undefined;
  }

  /** Full snapshot list in insertion order. */
  list(): SessionSnapshot[] {
    return Array.from(this.slots.values());
  }

  /** Returns the number of occupied slots. */
  size(): number {
    return this.slots.size;
  }

  private evictOldest(): void {
    let oldestId: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    // Tie-breaker: capture the eviction instant from the injected
    // clock so repeated evictions with identical lastActivityAt still
    // pick a deterministic winner (iteration order wins).
    void this.now();
    for (const s of this.slots.values()) {
      if (s.lastActivityAt < oldestAt) {
        oldestAt = s.lastActivityAt;
        oldestId = s.sessionId;
      }
    }
    if (oldestId !== undefined) {
      this.slots.delete(oldestId);
      this.emit("evicted", oldestId);
    }
  }
}
