/**
 * claudeProjectWatcher — watches `~/.claude/projects/<encoded-cwd>/`
 * for the new `<sessionId>.jsonl` file that claude creates whenever
 * it starts a brand-new session, and reports the session id back so
 * ptyRunner can link itself to that session in the daemon.
 *
 * Why this exists: ptyRunner registers its WS connection with the
 * daemon at startup, but it doesn't yet know the claude session_id
 * (claude hasn't started). Without the link, daemon falls back to
 * cwd matching, which picks the wrong tab when multiple sessions
 * share a cwd (e.g. Claude Code desktop app + a `claudedeck claude`
 * in the same project — pressing the slot for the desktop app jumps
 * to the terminal session by mistake). The link-session WS command
 * gives the daemon a 1:1 sessionId → pty-holder mapping so jump-to-tab
 * fires only for sessions that actually own a Ghostty tab.
 *
 * Limitation: only catches NEW session files. `claude --resume <id>`
 * appends to an existing file rather than creating one, so the
 * resume case won't auto-link. ptyHolder still gets keystroke routing
 * (cwd-based, unchanged), but jump-to-tab will fall through to
 * activate-only on resumed sessions. Documented in CLAUDE.md.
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
 * Watch the project dir for `cwd` and call `onSession(sessionId)` the
 * first time a NEW `<uuid>.jsonl` file appears. Files present at
 * startup are recorded as "already known" and ignored — only files
 * that materialise after watching starts are reported.
 *
 * @param {string} cwd
 * @param {(sessionId: string) => void} onSession
 * @param {{ logger?: (msg: string) => void }} [opts]
 * @returns {() => void} stop watching (call on shutdown)
 */
function watchForNewSession(cwd, onSession, opts = {}) {
  const log = opts.logger ?? (() => {});
  const dir = projectDirFor(cwd);

  /** Files we've already seen — never re-emit for these. */
  const known = new Set();
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith(".jsonl")) known.add(f);
    }
    log(`watching ${dir} (${known.size} existing sessions)`);
  } catch {
    log(`watching ${dir} (will create on first session)`);
  }

  let watcher = null;
  let pollTimer = null;
  let stopped = false;

  function check() {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        if (known.has(f)) continue;
        known.add(f);
        const sessionId = f.slice(0, -".jsonl".length);
        log(`detected new session ${sessionId}`);
        try {
          onSession(sessionId);
        } catch (err) {
          log(`onSession threw: ${err?.message ? err.message : String(err)}`);
        }
      }
    } catch {
      // dir disappeared, ignore
    }
  }

  function startWatcher() {
    if (stopped) return;
    try {
      watcher = fs.watch(dir, { persistent: false }, () => check());
      // Catch any files that materialised between readdirSync above and
      // fs.watch establishing — narrow window but real.
      check();
    } catch (err) {
      log(`fs.watch failed: ${err?.message ? err.message : String(err)}`);
    }
  }

  if (fs.existsSync(dir)) {
    startWatcher();
  } else {
    // Project dir doesn't exist yet (claude will create it on first
    // session). Poll the parent until our dir appears, then switch
    // to fs.watch. 1s cadence is plenty — claude takes longer than
    // that to boot.
    pollTimer = setInterval(() => {
      if (stopped) return;
      if (fs.existsSync(dir)) {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        check();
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
