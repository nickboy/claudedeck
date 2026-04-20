import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { PlanUsageSnapshot } from "./types";

export type PlanFetcher = (cookie: string) => Promise<PlanUsageSnapshot | { error: string }>;

type SetIntervalImpl = (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
type ClearIntervalImpl = (handle: ReturnType<typeof setInterval>) => void;

export interface PlanUsagePollerOptions {
  fetcher: PlanFetcher;
  intervalMs: number;
  cookiePath: string;
  clock?: () => number;
  setIntervalImpl?: SetIntervalImpl;
  clearIntervalImpl?: ClearIntervalImpl;
}

/**
 * Periodically fetches Claude Max plan usage and emits `update` / `error`.
 *
 * Injection seams:
 *   - `fetcher` — so tests can return a canned snapshot without hitting the network.
 *   - `setIntervalImpl` / `clearIntervalImpl` — so tests don't need real time.
 *   - `clock` — for deterministic `fetchedAt` stamping by fetchers that want it.
 *
 * Error policy: emit `error` and keep polling. Retry / backoff beyond
 * emit-and-wait-next-tick is Phase 5.3; see docs/deferred.md.
 */
export class PlanUsagePoller extends EventEmitter {
  private readonly fetcher: PlanFetcher;
  private readonly intervalMs: number;
  private readonly cookiePath: string;
  private readonly setIntervalImpl: SetIntervalImpl;
  private readonly clearIntervalImpl: ClearIntervalImpl;
  private handle: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(opts: PlanUsagePollerOptions) {
    super();
    this.fetcher = opts.fetcher;
    this.intervalMs = opts.intervalMs;
    this.cookiePath = opts.cookiePath;
    this.setIntervalImpl = opts.setIntervalImpl ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalImpl = opts.clearIntervalImpl ?? ((h) => clearInterval(h));
  }

  start(): void {
    if (this.running) return;
    const cookie = this.readCookie();
    if (cookie === null) {
      // Typed emit — consumers subscribe via .on("error", (reason: string) => …)
      this.emit(
        "error",
        `cookie not configured at ${this.cookiePath}; run \`claudedeck cookie-set\` to configure`,
      );
      return;
    }
    this.running = true;
    // Fire once immediately so the plugin doesn't wait a full interval for
    // the first snapshot. Don't await — start() stays sync.
    void this.tick(cookie);
    this.handle = this.setIntervalImpl(() => {
      void this.tick(cookie);
    }, this.intervalMs);
  }

  stop(): void {
    if (this.handle !== null) {
      this.clearIntervalImpl(this.handle);
      this.handle = null;
    }
    this.running = false;
  }

  private async tick(cookie: string): Promise<void> {
    try {
      const result = await this.fetcher(cookie);
      if ("error" in result) {
        this.emit("error", result.error);
        return;
      }
      this.emit("update", result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit("error", msg);
    }
  }

  private readCookie(): string | null {
    try {
      const raw = readFileSync(this.cookiePath, "utf8").trim();
      if (raw.length === 0) return null;
      return raw;
    } catch {
      return null;
    }
  }
}
