import { EventEmitter } from "node:events";
import type { PlanUsageSnapshot } from "./types";

/**
 * Plan-usage fetcher signature. The `cookie` argument is vestigial —
 * the production fetcher (`claudeAiFetcher.ts`) authenticates via
 * macOS Keychain (`Claude Code-credentials`) and ignores this value.
 * Kept on the type so older fetchers (or tests) that read it don't
 * break, but new callers should pass an empty string.
 */
export type PlanFetcher = (cookie: string) => Promise<PlanUsageSnapshot | { error: string }>;

type SetIntervalImpl = (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
type ClearIntervalImpl = (handle: ReturnType<typeof setInterval>) => void;

export interface PlanUsagePollerOptions {
  fetcher: PlanFetcher;
  intervalMs: number;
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
  private readonly setIntervalImpl: SetIntervalImpl;
  private readonly clearIntervalImpl: ClearIntervalImpl;
  private handle: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(opts: PlanUsagePollerOptions) {
    super();
    this.fetcher = opts.fetcher;
    this.intervalMs = opts.intervalMs;
    this.setIntervalImpl = opts.setIntervalImpl ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalImpl = opts.clearIntervalImpl ?? ((h) => clearInterval(h));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    console.log(`plan poller start intervalMs=${this.intervalMs}`);
    // Fire once immediately so the plugin doesn't wait a full interval for
    // the first snapshot. Don't await — start() stays sync. Errors from
    // the fetcher (e.g. Keychain missing, token expired, HTTP 401) flow
    // through `tick` and surface as `error` events; the poller keeps
    // ticking so a recovered token re-populates the snapshot at the
    // next interval.
    void this.tick();
    this.handle = this.setIntervalImpl(() => {
      void this.tick();
    }, this.intervalMs);
  }

  stop(): void {
    if (this.handle !== null) {
      this.clearIntervalImpl(this.handle);
      this.handle = null;
    }
    this.running = false;
  }

  private async tick(): Promise<void> {
    console.log("plan poll tick");
    try {
      // Pass empty cookie. The production fetcher reads from Keychain;
      // legacy fetchers that consumed this value have been removed.
      const result = await this.fetcher("");
      if ("error" in result) {
        console.log(`plan:error reason=${result.error}`);
        this.emit("error", result.error);
        return;
      }
      const summary = result.metrics.map((m) => `${m.key}=${Math.round(m.percentUsed)}%`).join(" ");
      console.log(`plan:update metrics=${result.metrics.length} ${summary}`);
      this.emit("update", result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`plan:error reason=${msg}`);
      this.emit("error", msg);
    }
  }
}
