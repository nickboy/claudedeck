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
});
