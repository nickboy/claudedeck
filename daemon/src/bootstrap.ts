import { loadConfig } from "./config";
import { type DaemonServer, startServer } from "./server";
import { StateStore } from "./stateStore";

export interface BootstrapOptions {
  configPath: string;
  /**
   * Optional port override. If provided, wins over `config.daemon.httpPort`.
   * Useful for tests where we want the OS to pick a free port (pass 0).
   */
  port?: number;
  version?: string;
}

export interface RunningDaemon {
  port: number;
  shutdown: () => Promise<void>;
  server: DaemonServer;
  store: StateStore;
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

  let closed = false;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await server.close();
  };

  return { port: server.port, shutdown, server, store };
}
