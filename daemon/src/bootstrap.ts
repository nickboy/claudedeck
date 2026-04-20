import { type PlanFetcher, createClaudeAiFetcher } from "./claudeAiFetcher";
import { loadConfig } from "./config";
import { PlanUsagePoller } from "./planUsagePoller";
import { type DaemonServer, startServer } from "./server";
import { StateStore } from "./stateStore";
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
   * avoid reading cookies and hitting the network.
   */
  plan?: {
    enable?: boolean;
    /** Inject a test fetcher. Defaults to `createClaudeAiFetcher()`. */
    fetcher?: PlanFetcher;
    /** Override the cookie path (defaults to `config.plan.cookiePath`). */
    cookiePath?: string;
    /** Override the interval (defaults to `config.plan.pollIntervalMs`). */
    intervalMs?: number;
  };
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

  const planEnabled = opts.plan?.enable ?? config.plan.enabled;
  let planPoller: PlanUsagePoller | undefined;
  if (planEnabled) {
    planPoller = new PlanUsagePoller({
      fetcher: opts.plan?.fetcher ?? createClaudeAiFetcher(),
      intervalMs: opts.plan?.intervalMs ?? config.plan.pollIntervalMs,
      cookiePath: opts.plan?.cookiePath ?? config.plan.cookiePath,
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
