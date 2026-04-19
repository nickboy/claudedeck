import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parse as parseToml } from "smol-toml";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Config {
  daemon: {
    hookSocketPath: string;
    controlSocketPath: string;
    wsHost: string;
    wsPort: number;
  };
  sessions: {
    max: number;
  };
  logging: {
    level: LogLevel;
    file: string;
  };
}

const HOME = homedir();

export const DEFAULT_CONFIG: Config = {
  daemon: {
    hookSocketPath: `${HOME}/.claudedeck/daemon.sock`,
    controlSocketPath: `${HOME}/.claudedeck/control.sock`,
    wsHost: "127.0.0.1",
    wsPort: 9127,
  },
  sessions: {
    max: 10,
  },
  logging: {
    level: "info",
    file: `${HOME}/.claudedeck/daemon.log`,
  },
};

const VALID_LOG_LEVELS: ReadonlySet<LogLevel> = new Set(["debug", "info", "warn", "error"]);

function expandTilde(path: string): string {
  if (path.startsWith("~/")) return HOME + path.slice(1);
  if (path === "~") return HOME;
  return path;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function loadConfig(path: string): Config {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as { code: string }).code === "ENOENT") {
      return DEFAULT_CONFIG;
    }
    throw err;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(raw) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse ${path}: ${msg}`);
  }

  return validate(parsed, path);
}

function validate(parsed: Record<string, unknown>, path: string): Config {
  const daemonSection = (parsed.daemon ?? {}) as Record<string, unknown>;
  const sessionsSection = (parsed.sessions ?? {}) as Record<string, unknown>;
  const loggingSection = (parsed.logging ?? {}) as Record<string, unknown>;

  const wsPort = daemonSection.ws_port ?? DEFAULT_CONFIG.daemon.wsPort;
  if (!isPositiveInt(wsPort)) {
    throw new Error(`${path}: daemon.ws_port must be a positive integer`);
  }

  const maxSessions = sessionsSection.max ?? DEFAULT_CONFIG.sessions.max;
  if (!isPositiveInt(maxSessions) || maxSessions > 100) {
    throw new Error(`${path}: sessions.max must be a positive integer ≤ 100`);
  }

  const logLevel = (loggingSection.level ?? DEFAULT_CONFIG.logging.level) as LogLevel;
  if (!VALID_LOG_LEVELS.has(logLevel)) {
    throw new Error(`${path}: logging.level must be one of ${[...VALID_LOG_LEVELS].join(", ")}`);
  }

  const stringOrDefault = (v: unknown, fallback: string): string =>
    typeof v === "string" ? expandTilde(v) : fallback;

  return {
    daemon: {
      hookSocketPath: stringOrDefault(
        daemonSection.hook_socket_path,
        DEFAULT_CONFIG.daemon.hookSocketPath,
      ),
      controlSocketPath: stringOrDefault(
        daemonSection.control_socket_path,
        DEFAULT_CONFIG.daemon.controlSocketPath,
      ),
      wsHost: stringOrDefault(daemonSection.ws_host, DEFAULT_CONFIG.daemon.wsHost),
      wsPort,
    },
    sessions: { max: maxSessions },
    logging: {
      level: logLevel,
      file: stringOrDefault(loggingSection.file, DEFAULT_CONFIG.logging.file),
    },
  };
}
