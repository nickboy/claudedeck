/**
 * shellPidResolver — walks a process ancestor chain to find the PID
 * that Ghostty's AppleScript dictionary reports for the tab where a
 * `claudedeck claude` invocation is running.
 *
 * Why: Ghostty exposes per-tab `pid` (the controlling shell), but
 * ptyRunner.cjs only knows its own PID. Process tree typically:
 *
 *   ghostty  →  zsh        ← Ghostty AS reports this
 *               │
 *               bash       (claudedeck wrapper)
 *               │
 *               bun
 *               │
 *               node ptyRunner.cjs  ← what process.pid gives us
 *               │
 *               claude
 *
 * This resolver walks up from ptyRunner's PID, returning the PID
 * whose parent is Ghostty. That matches what AS reports, so the
 * daemon's session:jump can pick the right tab.
 *
 * Falls back to startPid when no Ghostty ancestor is found (e.g. user
 * invoked claudedeck claude from a non-Ghostty terminal); daemon then
 * does a "best effort" activate without tab match.
 */

"use strict";

const { execFileSync } = require("node:child_process");

/**
 * Default ps-based lookup. Returns { ppid, comm } for `pid` or null
 * when ps fails (process gone, permission denied, etc.).
 */
function defaultLookup(pid) {
  try {
    const out = execFileSync("/bin/ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    // ps output: "<ppid> <comm>" with whitespace-separated fields.
    // comm may contain a path with spaces ("/Applications/Ghostty.app/...")
    // so split on first whitespace gap only.
    const match = out.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) return null;
    const ppid = Number.parseInt(match[1], 10);
    const comm = match[2].trim();
    if (Number.isNaN(ppid)) return null;
    return { ppid, comm };
  } catch {
    return null;
  }
}

/**
 * Walk upward from startPid until the parent process is Ghostty.
 * Return the pid whose parent is Ghostty (the controlling shell).
 *
 * @param {number} startPid     PID to start walking from (usually ptyRunner's own pid).
 * @param {(pid: number) => ({ppid: number, comm: string}|null)} [lookup]
 *                              Injectable for tests; defaults to /bin/ps.
 * @param {number} [maxHops]    Bail-out cap so a degenerate cycle can't hang. Default 16.
 * @returns {number}            Resolved shell PID, or startPid if no
 *                              Ghostty ancestor found within maxHops.
 */
function resolveShellPid(startPid, lookup = defaultLookup, maxHops = 16) {
  let pid = startPid;
  for (let i = 0; i < maxHops; i++) {
    const info = lookup(pid);
    if (!info) return pid;
    const { ppid } = info;
    if (ppid <= 1) return pid;
    const parentInfo = lookup(ppid);
    if (!parentInfo) return pid;
    if (/ghostty/i.test(parentInfo.comm)) return pid;
    pid = ppid;
  }
  return pid;
}

module.exports = { resolveShellPid, defaultLookup };
