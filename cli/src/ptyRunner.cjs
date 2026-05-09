#!/usr/bin/env node
/**
 * PTY runner — wraps `claude` in node-pty under Node.js runtime.
 *
 * Why a separate CJS file instead of inlining this in claudedeck.ts:
 * bun + node-pty is broken for real TTY allocation (verified
 * 2026-04-23: bash in a bun-invoked PTY exits with SIGHUP and no
 * output). Running the same code under Node works. This file is
 * spawned by `claudedeck claude` via `node path/to/ptyRunner.cjs`
 * with stdio:inherit, so Ghostty's TTY flows through Node into the
 * PTY and claude sees it as a proper controlling terminal.
 *
 * Communication with the daemon (WS registration + keystroke
 * injection) lives here too — we connect to ws://127.0.0.1:9127/ws,
 * send `pty-holder:register` with cwd/pid, and write any incoming
 * `pty-write` events into the local PTY. If the daemon is
 * unreachable, claude still works normally (user types manually);
 * only the Stream Deck keystroke shortcut is lost.
 *
 * argv layout: node ptyRunner.cjs <claudeBin> [claudeArgs...]
 */

const pty = require("node-pty");
const { homedir } = require("node:os");
const { appendFileSync, existsSync, mkdirSync } = require("node:fs");
const { resolve, join, dirname } = require("node:path");
const { WebSocket } = require("ws");
const { resolveAncestorPids } = require("./shellPidResolver.cjs");
const { watchForNewSession } = require("./claudeProjectWatcher.cjs");

const CLAUDEDECK_DIR = join(homedir(), ".claudedeck");
try {
  mkdirSync(CLAUDEDECK_DIR, { recursive: true });
} catch {}
const CLI_LOG = join(CLAUDEDECK_DIR, "cli.log");
const clog = (msg) => {
  try {
    appendFileSync(CLI_LOG, `${new Date().toISOString()} [pty] ${msg}\n`);
  } catch {}
};

const [claudeBin, ...claudeArgs] = process.argv.slice(2);
if (!claudeBin) {
  process.stderr.write("ptyRunner: missing claude binary path arg\n");
  process.exit(2);
}

const cols = process.stdout.columns || 120;
const rows = process.stdout.rows || 40;

clog(
  `spawn bin=${claudeBin} args=${JSON.stringify(
    claudeArgs,
  )} cwd=${process.cwd()} cols=${cols} rows=${rows} stdinTTY=${process.stdin.isTTY} stdoutTTY=${
    process.stdout.isTTY
  }`,
);

let proc;
try {
  proc = pty.spawn(claudeBin, claudeArgs, {
    name: "xterm-256color",
    cols,
    rows,
    cwd: process.cwd(),
    env: process.env,
    handleFlowControl: true,
  });
} catch (err) {
  clog(`spawn threw: ${err?.message ? err.message : String(err)}`);
  process.stderr.write(`ptyRunner: spawn failed: ${err?.message ? err.message : String(err)}\n`);
  process.exit(1);
}
clog(`spawned pid=${proc.pid}`);

// PTY stdout → user's stdout (inherited from caller → Ghostty TTY).
let firstDataLogged = false;
proc.onData((data) => {
  if (!firstDataLogged) {
    clog(`first pty data (${data.length} bytes)`);
    firstDataLogged = true;
  }
  process.stdout.write(data);
});

// User keystrokes → claude PTY stdin. Raw mode so individual keys
// (Ctrl+C, arrows, etc.) flow verbatim without line buffering.
const stdinIsTTY = process.stdin.isTTY;
if (stdinIsTTY) {
  try {
    process.stdin.setRawMode(true);
  } catch (err) {
    clog(`setRawMode true failed: ${err?.message}`);
  }
}
process.stdin.resume();
process.stdin.on("data", (buf) => {
  try {
    proc.write(buf.toString());
  } catch {
    // pty closed — caller already got onExit
  }
});

// SIGWINCH → resize PTY so claude's TUI re-renders at new cols/rows.
const onResize = () => {
  try {
    proc.resize(process.stdout.columns || 120, process.stdout.rows || 40);
  } catch {
    // pty gone — ignore
  }
};
if (process.stdout.isTTY) {
  process.stdout.on("resize", onResize);
}

// Compute every ancestor PID once at startup — Ghostty's AS
// dictionary reports `pid of focused terminal` as the FOREGROUND
// process group leader of the tab, which depending on what's running
// can be bun (when claudedeck claude is in foreground), bash (older
// wrapper), or zsh (idle). We can't predict which level Ghostty will
// report, so we send the whole chain and let the daemon match
// against any of them. Used by phase 6 jump-to-tab.
const ancestorPids = resolveAncestorPids(process.pid);
clog(`resolved ancestorPids=[${ancestorPids.join(",")}] (own pid=${process.pid})`);

// Once claude starts, it creates `~/.claude/projects/<cwd>/<sid>.jsonl`
// for the new session. We watch for that file so we can tell the
// daemon "this pty-holder owns session_id Y", giving the daemon a
// 1:1 sessionId → pty-holder mapping for jump-to-tab. Without this
// the daemon would fall back to cwd matching, which jumps to the
// wrong tab when multiple sessions share a project (e.g. desktop
// Claude Code + claudedeck claude in same folder).
//
// Limitation: claude --resume <id> appends to an existing file
// rather than creating a new one, so resume sessions won't auto-
// link. Keystroke routing still works (cwd-based, unchanged); only
// the cross-app jump falls back to bare activate for resumed sessions.
// Once the watcher identifies our claude session, we remember it for
// the lifetime of this ptyRunner. Daemon restarts wipe in-memory
// linkage state, so on every (re)connect we re-send link-session so
// the daemon can rebuild its sessionToHolder map. Without this, after
// `launchctl kickstart` the slot for our session would route via empty
// ancestorPids — daemon "knows the session" via auto-register but
// can't route a jump to the right Ghostty tab.
let knownSessionId = null;
const stopProjectWatcher = watchForNewSession(
  process.cwd(),
  (sessionId) => {
    knownSessionId = sessionId;
    sendLinkSession();
  },
  { logger: (msg) => clog(`watcher: ${msg}`) },
);

function sendLinkSession() {
  if (!knownSessionId) return;
  if (!daemonSocket || daemonSocket.readyState !== 1) {
    clog(`link queued sessionId=${knownSessionId} (ws not open)`);
    return;
  }
  try {
    daemonSocket.send(
      JSON.stringify({ type: "pty-holder:link-session", sessionId: knownSessionId }),
    );
    clog(`linked sessionId=${knownSessionId}`);
  } catch (err) {
    clog(`link send failed: ${err?.message}`);
  }
}

// Daemon WS registration so Stream Deck permission presses can
// translate into keystrokes on the local PTY. Best-effort — if the
// daemon isn't running, claude still works manually. Reconnects with
// exponential backoff so daemon restarts don't permanently break
// keystroke routing.
let daemonSocket = null;
let wsClosed = false;
let reconnectMs = 500;
const MAX_RECONNECT_MS = 30_000;

function connectDaemon() {
  if (wsClosed) return;
  try {
    daemonSocket = new WebSocket("ws://127.0.0.1:9127/ws");
  } catch (err) {
    clog(`ws ctor threw: ${err?.message}`);
    scheduleReconnect();
    return;
  }
  daemonSocket.on("open", () => {
    reconnectMs = 500; // reset backoff on successful connect
    try {
      daemonSocket.send(
        JSON.stringify({
          type: "pty-holder:register",
          cwd: process.cwd(),
          pid: process.pid,
          ancestorPids,
        }),
      );
      clog(
        `ws open + registered cwd=${process.cwd()} pid=${process.pid} ancestorPids=[${ancestorPids.join(",")}]`,
      );
      // (Re)send linkage on every connect so the daemon's restart-
      // wiped state gets rebuilt. No-op when we haven't identified a
      // session yet — knownSessionId stays null until the watcher fires.
      sendLinkSession();
    } catch (err) {
      clog(`ws register send failed: ${err?.message}`);
    }
  });
  daemonSocket.on("message", (raw) => {
    try {
      const parsed = JSON.parse(raw.toString());
      if (parsed.type === "pty-write" && typeof parsed.data === "string") {
        clog(`pty-write received bytes=${parsed.data.length}`);
        proc.write(parsed.data);
      }
    } catch {
      // malformed — ignore
    }
  });
  daemonSocket.on("error", () => {
    // suppress — daemon may not be up, and that's fine
  });
  daemonSocket.on("close", () => {
    clog("ws closed");
    daemonSocket = null;
    if (!wsClosed) scheduleReconnect();
  });
}

function scheduleReconnect() {
  const delay = reconnectMs;
  reconnectMs = Math.min(MAX_RECONNECT_MS, reconnectMs * 2);
  clog(`ws reconnect in ${delay}ms`);
  setTimeout(connectDaemon, delay);
}

connectDaemon();

proc.onExit(({ exitCode, signal }) => {
  clog(`exit exitCode=${exitCode} signal=${signal} firstData=${firstDataLogged}`);
  setTimeout(() => {
    if (stdinIsTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {}
    }
    process.stdin.pause();
    process.stdin.removeAllListeners("data");
    if (process.stdout.isTTY) process.stdout.removeListener("resize", onResize);
    // Tell the reconnect loop to stop firing now that we're tearing down.
    wsClosed = true;
    try {
      stopProjectWatcher();
    } catch {}
    try {
      daemonSocket?.close();
    } catch {}
    const code = exitCode != null ? exitCode : signal ? 128 + signal : 1;
    process.exit(code);
  }, 50);
});
