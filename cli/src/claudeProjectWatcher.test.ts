import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { createRequire } = await import("node:module");
const require_ = createRequire(import.meta.url);
const { encodeProjectPath, projectDirFor, watchForNewSession } = require_(
  "./claudeProjectWatcher.cjs",
) as {
  encodeProjectPath: (cwd: string) => string;
  projectDirFor: (cwd: string) => string;
  watchForNewSession: (
    cwd: string,
    onSession: (sessionId: string) => void,
    opts?: { logger?: (msg: string) => void },
  ) => () => void;
};

describe("encodeProjectPath", () => {
  test("encodes a typical absolute path with leading slash → leading hyphen", () => {
    expect(encodeProjectPath("/Users/nickboy/workspace/claudedeck")).toBe(
      "-Users-nickboy-workspace-claudedeck",
    );
  });

  test("preserves existing hyphens", () => {
    expect(encodeProjectPath("/Users/x/cs-7641-spring-2026")).toBe("-Users-x-cs-7641-spring-2026");
  });

  test("replaces spaces, tildes, dots, underscores with hyphens", () => {
    expect(encodeProjectPath("/Users/nick/foo bar/com~apple~cloud/baz.qux/_dot")).toBe(
      "-Users-nick-foo-bar-com-apple-cloud-baz-qux--dot",
    );
  });

  test("handles single-segment paths", () => {
    expect(encodeProjectPath("/")).toBe("-");
    expect(encodeProjectPath("foo")).toBe("foo");
  });
});

describe("projectDirFor", () => {
  test("places encoded name under ~/.claude/projects/", () => {
    const dir = projectDirFor("/Users/nickboy/workspace/claudedeck");
    expect(dir).toMatch(/[/\\]\.claude[/\\]projects[/\\]-Users-nickboy-workspace-claudedeck$/);
  });
});

describe("watchForNewSession", () => {
  // Use a temp dir as a stand-in for ~/.claude/projects to keep tests
  // hermetic. We override the resolved dir by passing a synthetic cwd
  // whose encoded form we control on disk.
  let tempRoot: string;
  let realCwd: string;

  beforeEach(() => {
    realCwd = process.cwd();
    tempRoot = join(tmpdir(), `claudedeck-watcher-test-${Date.now()}-${Math.random()}`);
    mkdirSync(tempRoot, { recursive: true });
  });

  afterEach(() => {
    process.chdir(realCwd);
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });

  test("calls onSession for files that appear AFTER watching starts", async () => {
    // Build a fake project dir matching what watchForNewSession() would compute
    // for our synthetic cwd. Since the watcher uses ~/.claude/projects, we
    // can't redirect it without monkeypatching; instead we drive the public
    // surface by using a cwd whose encoded path we make under the user's
    // real ~/.claude/projects (then clean up). This is integration-ish but
    // covers the contract.
    const mockSid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const cwd = join(tempRoot, "fake-project");
    mkdirSync(cwd, { recursive: true });
    const dir = projectDirFor(cwd);
    mkdirSync(dir, { recursive: true });

    const seen: string[] = [];
    const stop = watchForNewSession(cwd, (sid) => seen.push(sid));

    try {
      // Wait a tick so fs.watch is established before we write.
      await new Promise((r) => setTimeout(r, 50));
      writeFileSync(join(dir, `${mockSid}.jsonl`), "{}\n");
      // Allow filesystem event to propagate.
      await new Promise((r) => setTimeout(r, 200));
      expect(seen).toEqual([mockSid]);
    } finally {
      stop();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("does NOT report files that already existed at startup", async () => {
    const cwd = join(tempRoot, "preexisting-project");
    mkdirSync(cwd, { recursive: true });
    const dir = projectDirFor(cwd);
    mkdirSync(dir, { recursive: true });
    const oldSid = "11111111-1111-1111-1111-111111111111";
    writeFileSync(join(dir, `${oldSid}.jsonl`), "{}\n");

    const seen: string[] = [];
    const stop = watchForNewSession(cwd, (sid) => seen.push(sid));

    try {
      await new Promise((r) => setTimeout(r, 200));
      expect(seen).toEqual([]);
    } finally {
      stop();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("works when project dir doesn't exist yet (poll until it appears)", async () => {
    const cwd = join(tempRoot, "future-project");
    mkdirSync(cwd, { recursive: true });
    const dir = projectDirFor(cwd);
    // Intentionally do NOT create dir — let the watcher poll.

    const seen: string[] = [];
    const stop = watchForNewSession(cwd, (sid) => seen.push(sid));

    try {
      // Wait long enough for the 1s polling to pick up the dir creation.
      await new Promise((r) => setTimeout(r, 100));
      mkdirSync(dir, { recursive: true });
      const sid = "22222222-2222-2222-2222-222222222222";
      // Give the poller time to notice + switch to fs.watch.
      await new Promise((r) => setTimeout(r, 1500));
      writeFileSync(join(dir, `${sid}.jsonl`), "{}\n");
      await new Promise((r) => setTimeout(r, 300));
      expect(seen).toEqual([sid]);
    } finally {
      stop();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("stop() prevents future emissions and is safe to call twice", async () => {
    const cwd = join(tempRoot, "stop-project");
    mkdirSync(cwd, { recursive: true });
    const dir = projectDirFor(cwd);
    mkdirSync(dir, { recursive: true });

    const seen: string[] = [];
    const stop = watchForNewSession(cwd, (sid) => seen.push(sid));

    try {
      await new Promise((r) => setTimeout(r, 50));
      stop();
      stop(); // idempotent
      writeFileSync(join(dir, "33333333-3333-3333-3333-333333333333.jsonl"), "{}\n");
      await new Promise((r) => setTimeout(r, 200));
      expect(seen).toEqual([]);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });
});
