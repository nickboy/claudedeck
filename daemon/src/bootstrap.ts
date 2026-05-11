import { type PlanFetcher, makeClaudeAiFetcher } from "./claudeAiFetcher";
import { loadConfig } from "./config";
import { PlanUsagePoller } from "./planUsagePoller";
import { type DaemonServer, startServer } from "./server";
import { StateStore } from "./stateStore";
import { type SelfHealOptions, selfHealStatuslines } from "./statuslineAutoPatch";
import type { PlanUsageSnapshot } from "./types";

export interface BootstrapOptions {
  configPath: string;
  /**
   * Optional port override. If provided, wins over `config.daemon.httpPort`.
   * Useful for tests where we want the OS to pick a free port (pass 0).
   */
  port?: number;
  version?: string;
  /**
   * Plan-usage poller knobs. Tests typically pass `{ enable: false }` to
   * avoid hitting the network.
   */
  plan?: {
    enable?: boolean;
    /** Inject a test fetcher. Defaults to `makeClaudeAiFetcher()`. */
    fetcher?: PlanFetcher;
    /** Override the interval (defaults to `config.plan.pollIntervalMs`). */
    intervalMs?: number;
  };
  /**
   * Statusline self-heal scan that runs once at startup. Default
   * enabled; tests pass `{ enable: false }` to skip the real-filesystem
   * scan, or `{ installer: fakeFn }` to inject a stub.
   */
  statuslineHeal?: { enable?: boolean } & SelfHealOptions;
}

export interface RunningDaemon {
  port: number;
  shutdown: () => Promise<void>;
  server: DaemonServer;
  store: StateStore;
  planPoller?: PlanUsagePoller;
}

export async function bootstrap(opts: BootstrapOptions): Promise<RunningDaemon> {
  const config = loadConfig(opts.configPath);
  const store = new StateStore({ now: () => Date.now(), maxSessions: config.sessions.max });
  const server = await startServer({
    host: config.daemon.httpHost,
    port: opts.port ?? config.daemon.httpPort,
    store,
    version: opts.version,
  });

  const healEnabled = opts.statuslineHeal?.enable ?? true;
  if (healEnabled) {
    selfHealStatuslines({
      scriptPath: opts.statuslineHeal?.scriptPath,
      installer: opts.statuslineHeal?.installer,
      log: opts.statuslineHeal?.log,
    });
  }

  const planEnabled = opts.plan?.enable ?? config.plan.enabled;
  let planPoller: PlanUsagePoller | undefined;
  if (planEnabled) {
    planPoller = new PlanUsagePoller({
      fetcher: opts.plan?.fetcher ?? makeClaudeAiFetcher(),
      intervalMs: opts.plan?.intervalMs ?? config.plan.pollIntervalMs,
      // Gate the API hit on statusline freshness: when Claude Code is
      // actively pushing rate_limits per turn, skip the rate-limited
      // /api/oauth/usage endpoint entirely.
      getLastStatuslineAt: () => store.getLastStatuslineRateLimitsAt(),
    });
    wirePlanPollerToBroadcast(planPoller, server);
    planPoller.start();
  }

  let closed = false;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    planPoller?.stop();
    await server.close();
  };

  return { port: server.port, shutdown, server, store, planPoller };
}

/**
 * Forward the poller's events onto every connected WS subscriber. Extracted
 * so tests can assert the mapping independently of the timing of the first
 * poll.
 */
export function wirePlanPollerToBroadcast(poller: PlanUsagePoller, server: DaemonServer): void {
  poller.on("update", (snapshot: PlanUsageSnapshot) => {
    server.broadcast({ type: "plan:update", snapshot });
  });
  poller.on("error", (reason: string) => {
    server.broadcast({ type: "plan:error", reason });
  });
}
