/**
 * claudeProjectWatcher — watches `~/.claude/projects/<encoded-cwd>/`
 * to identify which claude session this ptyRunner is wrapping, and
 * reports the sessionId back so ptyRunner can link itself to that
 * session in the daemon.
 *
 * Why this exists: ptyRunner registers its WS connection with the
 * daemon at startup, but it doesn't yet know the claude session_id
 * (claude hasn't started, or the user hasn't picked a session via
 * the `--resume` picker). The link lets the daemon do a 1:1
 * sessionId → pty-holder mapping for jump-to-tab, instead of
 * guessing via cwd.
 *
 * Detection covers both new and resumed sessions:
 *
 * 1. **New session** — `claudedeck claude` (no resume): claude
 *    creates `<sid>.jsonl`. The new file's mtime is later than our
 *    startup; we link it.
 *
 * 2. **Resumed session** — `claudedeck claude --resume`/`-r`: claude
 *    appends to an existing `<sid>.jsonl`, bumping its mtime. The
 *    file isn't new, but its mtime IS now-ish. We pick the most
 *    recently-touched file whose mtime is at-or-after our startup
 *    time — that's the file the running claude is writing to.
 *
 * Once we successfully link one session, we stop emitting (each
 * ptyRunner instance wraps exactly one claude session for life).
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

/**
 * Encode an absolute filesystem path the same way claude does for
 * naming `~/.claude/projects/<encoded>/`. Empirically all non-
 * alphanumeric / non-hyphen characters become `-`, including `/`,
 * spaces, dots, underscores, and unicode-printable chars like `~`.
 */
function encodeProjectPath(cwd) {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

function projectDirFor(cwd) {
  return path.join(os.homedir(), ".claude", "projects", encodeProjectPath(cwd));
}

/**
 * Watch the project dir for `cwd` and call `onSession(sessionId)`
 * exactly once when we identify the claude session this ptyRunner
 * is wrapping.
 *
 * Identification picks the `.jsonl` whose mtime is the most recent
 * AND newer than the watcher's startup time. The file may already
 * exist (resume case — claude appends) or appear fresh (new session).
 *
 * Mtime cutoff guards against pre-existing-but-untouched files being
 * mis-identified: if the user just opened a fresh `claudedeck claude`
 * and another file in the dir is older than now, we don't link to
 * that older file. Only files touched since we started watching qualify.
 *
 * @param {string} cwd
 * @param {(sessionId: string) => void} onSession
 * @param {{ logger?: (msg: string) => void, now?: () => number }} [opts]
 * @returns {() => void} stop watching (call on shutdown)
 */
function watchForNewSession(cwd, onSession, opts = {}) {
  const log = opts.logger ?? (() => {});
  const now = opts.now ?? (() => Date.now());
  const dir = projectDirFor(cwd);
  // Cutoff: only files touched at-or-after this moment count. A small
  // -100ms tolerance covers the gap between watcher construction and
  // fs.watch attaching, plus minor clock skew. We compare mtimeMs >=
  // cutoffMs below.
  const cutoffMs = now() - 100;

  let watcher = null;
  let pollTimer = null;
  let stopped = false;
  let linked = false;

  function tryLink() {
    if (linked || stopped) return;
    let bestFile = null;
    let bestMtime = Number.NEGATIVE_INFINITY;
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        let stat;
        try {
          stat = fs.statSync(path.join(dir, f));
        } catch {
          continue;
        }
        if (stat.mtimeMs < cutoffMs) continue;
        if (stat.mtimeMs > bestMtime) {
          bestMtime = stat.mtimeMs;
          bestFile = f;
        }
      }
    } catch {
      // dir disappeared, ignore
      return;
    }
    if (!bestFile) return;
    const sessionId = bestFile.slice(0, -".jsonl".length);
    linked = true;
    log(`linking session ${sessionId}`);
    try {
      onSession(sessionId);
    } catch (err) {
      log(`onSession threw: ${err?.message ? err.message : String(err)}`);
    }
  }

  function startWatcher() {
    if (stopped) return;
    try {
      watcher = fs.watch(dir, { persistent: false }, () => tryLink());
      // Race window: claude might have already touched a file between
      // mkdir of the project dir and fs.watch attaching. One initial
      // check covers that.
      tryLink();
      log(`watching ${dir}`);
    } catch (err) {
      log(`fs.watch failed: ${err?.message ? err.message : String(err)}`);
    }
  }

  if (fs.existsSync(dir)) {
    startWatcher();
  } else {
    // Project dir doesn't exist yet (claude will create it on first
    // session). Poll the parent until our dir appears, then switch
    // to fs.watch.
    log(`waiting for ${dir} to be created`);
    pollTimer = setInterval(() => {
      if (stopped) return;
      if (fs.existsSync(dir)) {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        startWatcher();
      }
    }, 1000);
  }

  return function close() {
    stopped = true;
    if (watcher) {
      try {
        watcher.close();
      } catch {}
      watcher = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };
}

module.exports = { encodeProjectPath, projectDirFor, watchForNewSession };
