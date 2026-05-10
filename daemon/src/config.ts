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
  };
  wispr: {
    /**
     * macOS key code for the keystroke the daemon synthesizes when
     * the Stream Deck Wispr Flow action is pressed. Must match the
     * hotkey the user has assigned in Wispr Flow → Settings →
     * Shortcuts → Hands-free. Defaults to 80 (F19): no Mac keyboard
     * generates F19 in hardware, so it can't clash with anything
     * the user types. Override via `[wispr] hotkey = 79` (F18) etc.
     */
    hotkey: number;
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
  },
  wispr: {
    hotkey: 80,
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
  const wisprSection = (parsed.wispr ?? {}) as Record<string, unknown>;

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

  const wisprHotkey = wisprSection.hotkey ?? DEFAULT_CONFIG.wispr.hotkey;
  if (!isPositiveInt(wisprHotkey)) {
    throw new Error(`${path}: wispr.hotkey must be a positive integer (macOS key code)`);
  }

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
    },
    wispr: {
      hotkey: wisprHotkey,
    },
  };
}
