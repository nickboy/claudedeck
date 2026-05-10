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
    opts?: { logger?: (msg: string) => void; now?: () => number },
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

  test("ignores files whose mtime predates the watcher startup (stale sessions)", async () => {
    const cwd = join(tempRoot, "preexisting-project");
    mkdirSync(cwd, { recursive: true });
    const dir = projectDirFor(cwd);
    mkdirSync(dir, { recursive: true });
    const oldSid = "11111111-1111-1111-1111-111111111111";
    writeFileSync(join(dir, `${oldSid}.jsonl`), "{}\n");

    const seen: string[] = [];
    // Inject a `now` function that returns a moment in the future so
    // the freshly-written file's mtime is "older than cutoff". Mirrors
    // the real-world case of stale session files in the project dir.
    const fakeNow = Date.now() + 60_000;
    const stop = watchForNewSession(cwd, (sid) => seen.push(sid), {
      now: () => fakeNow,
    });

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

  test("links a pre-existing file when its mtime is bumped after startup (resume case)", async () => {
    // Mirrors `claudedeck claude --resume`: file is already there from
    // a previous session, claude appends to it after the watcher
    // starts → mtime moves forward → we link it.
    const cwd = join(tempRoot, "resume-project");
    mkdirSync(cwd, { recursive: true });
    const dir = projectDirFor(cwd);
    mkdirSync(dir, { recursive: true });
    const sid = "44444444-4444-4444-4444-444444444444";
    const file = join(dir, `${sid}.jsonl`);
    writeFileSync(file, "{}\n");
    // Backdate the file so it doesn't qualify yet.
    const past = (Date.now() - 60_000) / 1000;
    require("node:fs").utimesSync(file, past, past);

    const seen: string[] = [];
    const stop = watchForNewSession(cwd, (sid) => seen.push(sid));

    try {
      await new Promise((r) => setTimeout(r, 50));
      // Simulate claude appending: bump mtime + add content.
      writeFileSync(file, '{}\n{"resumed":true}\n');
      await new Promise((r) => setTimeout(r, 200));
      expect(seen).toEqual([sid]);
    } finally {
      stop();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("when multiple qualifying files appear together, picks the most recent mtime", async () => {
    // Models the case where claude touched two files near-simultaneously
    // before the watcher's initial scan ran. Both files exist with
    // mtime ≥ cutoff at the moment of `tryLink`; the more-recent wins.
    const cwd = join(tempRoot, "race-project");
    mkdirSync(cwd, { recursive: true });
    const dir = projectDirFor(cwd);
    mkdirSync(dir, { recursive: true });
    const sidA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const sidB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const fileA = join(dir, `${sidA}.jsonl`);
    const fileB = join(dir, `${sidB}.jsonl`);
    writeFileSync(fileA, "{}\n");
    writeFileSync(fileB, "{}\n");
    // Force B's mtime to be strictly later than A's so the tie-break
    // is deterministic regardless of filesystem timestamp resolution.
    const fsm = require("node:fs");
    const nowSec = Date.now() / 1000;
    fsm.utimesSync(fileA, nowSec - 1, nowSec - 1);
    fsm.utimesSync(fileB, nowSec, nowSec);

    const seen: string[] = [];
    // Cutoff = far in the past so both files qualify.
    const stop = watchForNewSession(cwd, (sid) => seen.push(sid), {
      now: () => Date.now() - 60_000,
    });

    try {
      await new Promise((r) => setTimeout(r, 200));
      expect(seen).toEqual([sidB]);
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
