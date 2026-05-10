import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, loadConfig } from "./config";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-config-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const writeConfig = (body: string): string => {
  const path = join(dir, "config.toml");
  writeFileSync(path, body);
  return path;
};

describe("loadConfig", () => {
  test("returns defaults when file does not exist", () => {
    const config = loadConfig(join(dir, "missing.toml"));
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  test("expands ~ in the log file path", () => {
    const home = process.env.HOME ?? "/Users/someone";
    const path = writeConfig(`
[logging]
file = "~/.claudedeck/custom.log"
`);
    const config = loadConfig(path);
    expect(config.logging.file).toBe(`${home}/.claudedeck/custom.log`);
  });

  test("merges partial config with defaults", () => {
    const path = writeConfig(`
[sessions]
max = 5
`);
    const config = loadConfig(path);
    expect(config.sessions.max).toBe(5);
    expect(config.daemon.httpPort).toBe(DEFAULT_CONFIG.daemon.httpPort);
    expect(config.daemon.httpHost).toBe(DEFAULT_CONFIG.daemon.httpHost);
  });

  test("validates http_port is a positive integer", () => {
    const path = writeConfig(`
[daemon]
http_port = -1
`);
    expect(() => loadConfig(path)).toThrow(/http_port.*positive integer/);
  });

  test("validates sessions.max is between 1 and 100", () => {
    const path = writeConfig(`
[sessions]
max = 0
`);
    expect(() => loadConfig(path)).toThrow(/sessions\.max/);
  });

  test("surfaces TOML parse errors with the file path", () => {
    const path = writeConfig("this is [[[ not valid toml");
    expect(() => loadConfig(path)).toThrow(new RegExp(path.replace(/\//g, "\\/")));
  });

  test("loads logging.level", () => {
    const path = writeConfig(`
[logging]
level = "debug"
`);
    const config = loadConfig(path);
    expect(config.logging.level).toBe("debug");
  });

  test("rejects unknown logging.level", () => {
    const path = writeConfig(`
[logging]
level = "verbose"
`);
    expect(() => loadConfig(path)).toThrow(/logging\.level/);
  });

  test("accepts custom http_host and http_port", () => {
    const path = writeConfig(`
[daemon]
http_host = "127.0.0.1"
http_port = 9200
`);
    const config = loadConfig(path);
    expect(config.daemon.httpHost).toBe("127.0.0.1");
    expect(config.daemon.httpPort).toBe(9200);
  });

  test("plan defaults match DEFAULT_CONFIG when no plan section present", () => {
    const path = writeConfig("[daemon]\nhttp_port = 9127\n");
    const config = loadConfig(path);
    expect(config.plan.enabled).toBe(true);
    expect(config.plan.pollIntervalMs).toBe(60_000);
  });

  test("accepts plan.enabled / plan.poll_interval_ms (cookie_path silently ignored)", () => {
    // cookie_path used to gate the poller. Since the production fetcher
    // reads from macOS Keychain instead, the field is no longer parsed.
    // Existing configs that still set it should load without error;
    // the value is just ignored.
    const path = writeConfig(`
[plan]
enabled = false
poll_interval_ms = 15000
cookie_path = "~/.custom/cookie"
`);
    const config = loadConfig(path);
    expect(config.plan.enabled).toBe(false);
    expect(config.plan.pollIntervalMs).toBe(15000);
  });

  test("rejects non-boolean plan.enabled", () => {
    const path = writeConfig('[plan]\nenabled = "yes"\n');
    expect(() => loadConfig(path)).toThrow(/plan\.enabled/);
  });

  test("rejects non-positive plan.poll_interval_ms", () => {
    const path = writeConfig("[plan]\npoll_interval_ms = 0\n");
    expect(() => loadConfig(path)).toThrow(/poll_interval_ms/);
  });

  test("wispr.hotkey defaults to ctrl+opt+space when no wispr section present", () => {
    const path = writeConfig("[daemon]\nhttp_port = 9127\n");
    const config = loadConfig(path);
    expect(config.wispr.hotkey).toBe("ctrl+opt+space");
  });

  test("accepts wispr.hotkey override (e.g. ctrl+opt+w)", () => {
    const path = writeConfig('[wispr]\nhotkey = "ctrl+opt+w"\n');
    const config = loadConfig(path);
    expect(config.wispr.hotkey).toBe("ctrl+opt+w");
  });

  test("rejects non-string wispr.hotkey", () => {
    const path = writeConfig("[wispr]\nhotkey = 80\n");
    expect(() => loadConfig(path)).toThrow(/wispr\.hotkey/);
  });

  test("rejects unparseable wispr.hotkey at load time, not on first press", () => {
    const path = writeConfig('[wispr]\nhotkey = "ctrl+nonsense"\n');
    expect(() => loadConfig(path)).toThrow(/wispr\.hotkey.*unrecognized/);
  });

  test("rejects modifier-only wispr.hotkey", () => {
    const path = writeConfig('[wispr]\nhotkey = "ctrl+shift"\n');
    expect(() => loadConfig(path)).toThrow(/wispr\.hotkey.*non-modifier/);
  });
});
