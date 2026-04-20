import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parse as parseToml } from "smol-toml";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Config {
  daemon: {
    httpHost: string;
    httpPort: number;
  };
  sessions: {
    max: number;
  };
  logging: {
    level: LogLevel;
    file: string;
  };
  plan: {
    enabled: boolean;
    pollIntervalMs: number;
    cookiePath: string;
  };
}

const HOME = homedir();

export const DEFAULT_CONFIG: Config = {
  daemon: {
    httpHost: "127.0.0.1",
    httpPort: 9127,
  },
  sessions: {
    max: 10,
  },
  logging: {
    level: "info",
    file: `${HOME}/.claudedeck/daemon.log`,
  },
  plan: {
    enabled: true,
    pollIntervalMs: 60_000,
    cookiePath: `${HOME}/.claudedeck/cookie`,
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
  const planSection = (parsed.plan ?? {}) as Record<string, unknown>;

  const httpPort = daemonSection.http_port ?? DEFAULT_CONFIG.daemon.httpPort;
  if (!isPositiveInt(httpPort)) {
    throw new Error(`${path}: daemon.http_port must be a positive integer`);
  }

  const maxSessions = sessionsSection.max ?? DEFAULT_CONFIG.sessions.max;
  if (!isPositiveInt(maxSessions) || maxSessions > 100) {
    throw new Error(`${path}: sessions.max must be a positive integer ≤ 100`);
  }

  const logLevel = (loggingSection.level ?? DEFAULT_CONFIG.logging.level) as LogLevel;
  if (!VALID_LOG_LEVELS.has(logLevel)) {
    throw new Error(`${path}: logging.level must be one of ${[...VALID_LOG_LEVELS].join(", ")}`);
  }

  const planEnabledRaw = planSection.enabled;
  let planEnabled = DEFAULT_CONFIG.plan.enabled;
  if (planEnabledRaw !== undefined) {
    if (typeof planEnabledRaw !== "boolean") {
      throw new Error(`${path}: plan.enabled must be a boolean`);
    }
    planEnabled = planEnabledRaw;
  }

  const pollIntervalMs = planSection.poll_interval_ms ?? DEFAULT_CONFIG.plan.pollIntervalMs;
  if (!isPositiveInt(pollIntervalMs)) {
    throw new Error(`${path}: plan.poll_interval_ms must be a positive integer`);
  }

  const cookiePathRaw = planSection.cookie_path;
  if (cookiePathRaw !== undefined && typeof cookiePathRaw !== "string") {
    throw new Error(`${path}: plan.cookie_path must be a string`);
  }
  const cookiePath =
    typeof cookiePathRaw === "string" ? expandTilde(cookiePathRaw) : DEFAULT_CONFIG.plan.cookiePath;

  const stringOrDefault = (v: unknown, fallback: string): string =>
    typeof v === "string" ? expandTilde(v) : fallback;

  return {
    daemon: {
      httpHost: stringOrDefault(daemonSection.http_host, DEFAULT_CONFIG.daemon.httpHost),
      httpPort,
    },
    sessions: { max: maxSessions },
    logging: {
      level: logLevel,
      file: stringOrDefault(loggingSection.file, DEFAULT_CONFIG.logging.file),
    },
    plan: {
      enabled: planEnabled,
      pollIntervalMs,
      cookiePath,
    },
  };
}
