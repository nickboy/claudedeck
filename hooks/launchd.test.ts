import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LABEL,
  buildLaunchAgentPlist,
  isLaunchAgentPlistOurs,
  writeLaunchAgentPlist,
} from "./launchd";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-launchd-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("buildLaunchAgentPlist", () => {
  test("contains the ClaudeDeck label by default", () => {
    const plist = buildLaunchAgentPlist({
      binaryPath: "/fake/bin/claudedeck-daemon",
      logPath: "/fake/log.log",
    });
    expect(plist).toContain("<string>com.nickboy.claudedeck</string>");
  });

  test("accepts a custom label", () => {
    const plist = buildLaunchAgentPlist({
      label: "com.custom.label",
      binaryPath: "/x",
      logPath: "/y",
    });
    expect(plist).toContain("<string>com.custom.label</string>");
    expect(plist).not.toContain(DEFAULT_LABEL);
  });

  test("includes binary path in ProgramArguments", () => {
    const plist = buildLaunchAgentPlist({
      binaryPath: "/Users/nick/.local/bin/claudedeck-daemon",
      logPath: "/tmp/x.log",
    });
    expect(plist).toContain("<string>/Users/nick/.local/bin/claudedeck-daemon</string>");
  });

  test("wires StandardOutPath and StandardErrorPath to the log path", () => {
    const plist = buildLaunchAgentPlist({
      binaryPath: "/x",
      logPath: "/tmp/deck.log",
    });
    expect(plist).toContain("<key>StandardOutPath</key>");
    expect(plist).toContain("<key>StandardErrorPath</key>");
    expect(plist).toContain("<string>/tmp/deck.log</string>");
  });

  test("KeepAlive and RunAtLoad are both true", () => {
    const plist = buildLaunchAgentPlist({ binaryPath: "/x", logPath: "/y" });
    expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
  });

  test("output starts with the standard XML/DOCTYPE preamble", () => {
    const plist = buildLaunchAgentPlist({ binaryPath: "/x", logPath: "/y" });
    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(plist).toContain("<!DOCTYPE plist PUBLIC");
  });

  test.skipIf(process.platform !== "darwin")("passes macOS `plutil -lint` validation", async () => {
    const target = join(dir, "validate.plist");
    writeLaunchAgentPlist(target, { binaryPath: "/x", logPath: "/y" });
    const proc = Bun.spawn(["plutil", "-lint", target], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
  });

  test("escapes XML-special characters in paths", () => {
    const plist = buildLaunchAgentPlist({
      binaryPath: "/weird/<x>&'\".log",
      logPath: "/y",
    });
    expect(plist).toContain("&lt;x&gt;&amp;&apos;&quot;.log");
  });
});

describe("writeLaunchAgentPlist", () => {
  test("writes plist to the target path", () => {
    const target = join(dir, "com.nickboy.claudedeck.plist");
    writeLaunchAgentPlist(target, { binaryPath: "/x", logPath: "/y" });
    const content = readFileSync(target, "utf8");
    expect(content).toContain("<string>com.nickboy.claudedeck</string>");
  });

  test("overwrites existing file", () => {
    const target = join(dir, "com.nickboy.claudedeck.plist");
    writeFileSync(target, "old content");
    writeLaunchAgentPlist(target, { binaryPath: "/x", logPath: "/y" });
    const content = readFileSync(target, "utf8");
    expect(content).not.toContain("old content");
    expect(content).toContain("<string>com.nickboy.claudedeck</string>");
  });
});

describe("isLaunchAgentPlistOurs", () => {
  test("true when label matches default", () => {
    const target = join(dir, "candidate.plist");
    writeLaunchAgentPlist(target, { binaryPath: "/x", logPath: "/y" });
    expect(isLaunchAgentPlistOurs(target)).toBe(true);
  });

  test("true when label matches custom label we registered", () => {
    const target = join(dir, "candidate.plist");
    writeLaunchAgentPlist(target, {
      label: "com.nickboy.claudedeck.variant",
      binaryPath: "/x",
      logPath: "/y",
    });
    expect(isLaunchAgentPlistOurs(target, "com.nickboy.claudedeck.variant")).toBe(true);
  });

  test("false on plist with a different label", () => {
    const target = join(dir, "stranger.plist");
    writeLaunchAgentPlist(target, {
      label: "org.other.tool",
      binaryPath: "/x",
      logPath: "/y",
    });
    expect(isLaunchAgentPlistOurs(target)).toBe(false);
  });

  test("false when file does not exist", () => {
    expect(isLaunchAgentPlistOurs(join(dir, "missing.plist"))).toBe(false);
  });
});
