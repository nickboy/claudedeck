import type { ServerWebSocket } from "bun";
import { type ArrowDirection, runArrowKey } from "./arrowKeyTrigger";
import { type JumpTarget, runJump } from "./ghosttyFocus";
import { dispatchHook } from "./hookDispatch";
import type { StateStore } from "./stateStore";
import { StatuslineAutoPatcher } from "./statuslineAutoPatch";
import type {
  ContextUsage,
  PermissionDecision,
  PermissionKind,
  PlanMetric,
  PlanUsageSnapshot,
  WsCommand,
  WsEvent,
} from "./types";
import { type TriggerAction, runTrigger as runWisprTrigger } from "./wisprFlowTrigger";

export type { JumpTarget } from "./ghosttyFocus";

/**
 * Extract the bits we care about from Claude Code's statusline JSON
 * (https://code.claude.com/docs/en/statusline). Tolerant of missing
 * fields — Anthropic adds new fields over time, and we only care about
 * the `context_window` block. Returns `null` if the payload doesn't
 * carry usable context info (e.g. an early-init statusline call before
 * the conversation has any usage to report).
 */
export function parseContextUsageFromStatusline(payload: unknown): ContextUsage | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const cw = root.context_window;
  if (!cw || typeof cw !== "object") return null;
  const c = cw as Record<string, unknown>;

  const limit = numberOrNull(c.context_window_size);
  const percent = numberOrNull(c.used_percentage);
  // Total tokens currently in this request's prompt. Statusline post-
  // v2.1.132 collapses input + cache into `total_input_tokens` (per
  // Anthropic's prompt-caching docs, that already represents
  // `cache_read + cache_creation + input`). Older clients may carry
  // a per-bucket `current_usage` object — sum it as a fallback.
  let used = numberOrNull(c.total_input_tokens);
  if (used === null) {
    const cur = c.current_usage;
    if (cur && typeof cur === "object") {
      const u = cur as Record<string, number>;
      used =
        (u.input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0);
    }
  }

  if (limit === null || percent === null || used === null) return null;

  const modelId = typeof root.model_id === "string" ? root.model_id : "";
  return {
    used,
    limit,
    percentUsed: Math.max(0, Math.min(100, Math.round(percent))),
    modelId,
    fetchedAt: Date.now(),
  };
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Extract Claude-Max plan-usage buckets from Claude Code's statusline
 * JSON. As of v1.2.80+, the same numbers claude.ai's web UI shows are
 * pushed per-turn under `rate_limits.{five_hour,seven_day}` — using
 * them as a push channel sidesteps the rate-limited `/api/oauth/usage`
 * polling path entirely (see PR #58's docs for the 429 backstory).
 *
 * Tolerant of missing buckets — if Anthropic only sends `five_hour`,
 * we return a one-metric snapshot. Returns `null` when no parsable
 * buckets are found (e.g. older Claude Code clients that don't emit
 * `rate_limits` at all). Anthropic surfaces `resets_at` as Unix
 * **seconds**; our `PlanMetric.resetAt` is Unix **ms**, hence the
 * `* 1000`.
 */
export function parseRateLimitsFromStatusline(
  payload: unknown,
  fetchedAt: number,
): PlanUsageSnapshot | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const rl = root.rate_limits;
  if (!rl || typeof rl !== "object") return null;
  const rlObj = rl as Record<string, unknown>;
  const metrics: PlanMetric[] = [];

  const fiveHour = pluckRateLimitBucket(rlObj, "five_hour");
  if (fiveHour) metrics.push({ key: "fiveHour", label: "5h session", ...fiveHour });

  const sevenDay = pluckRateLimitBucket(rlObj, "seven_day");
  if (sevenDay) metrics.push({ key: "sevenDay", label: "7d all models", ...sevenDay });

  if (metrics.length === 0) return null;
  return { metrics, fetchedAt };
}

function pluckRateLimitBucket(
  rl: Record<string, unknown>,
  key: string,
): { percentUsed: number; resetAt: number | null } | null {
  const bucket = rl[key];
  if (!bucket || typeof bucket !== "object") return null;
  const b = bucket as Record<string, unknown>;
  const percent = numberOrNull(b.used_percentage);
  if (percent === null) return null;
  const resetsSec = numberOrNull(b.resets_at);
  return {
    percentUsed: Math.max(0, Math.min(100, Math.round(percent))),
    resetAt: resetsSec === null ? null : Math.round(resetsSec * 1000),
  };
}

export interface ServerOptions {
  host: string;
  /** Pass 0 to let the OS pick a free port (useful in tests). */
  port: number;
  store: StateStore;
  version?: string;
  /**
   * Side-effect invoked when a plugin sends `session:jump`. Receives
   * a tagged JumpTarget computed from the session's pty-holder
   * linkage:
   *   - linked holder    → ghostty-tab + ancestorPids
   *   - cwd has a holder but session not linked → ghostty-bare
   *   - no holder for cwd → claude-app
   * Defaults to `runJump` (osascript spawn). Tests inject a stub
   * to assert the target without running AppleScript.
   */
  focusApp?: (target: JumpTarget) => void;
  /**
   * Side-effect invoked when a plugin sends `wispr-flow:start` or
   * `wispr-flow:stop`. Receives the action ("start" or "stop") and
   * opens the matching `wispr-flow://(start|stop)-hands-free`
   * deeplink. Tests inject a stub to assert the call without
   * launching `open`.
   */
  triggerWispr?: (action: TriggerAction) => void;
  /**
   * Side-effect invoked when a plugin sends `arrow:up` or
   * `arrow:down`. Synthesizes an arrow keystroke into the focused
   * app via osascript. Tests inject a stub.
   */
  triggerArrow?: (direction: ArrowDirection) => void;
  /**
   * Hook that auto-patches a project's `.claude/settings.local.json`
   * to add our statusLine forwarder. Called on SessionStart so
   * any project the user opens — even one we never saw at install
   * time — gets context-% reporting on its 2nd-and-later sessions.
   * Tests inject a stub patcher; production gets the default
   * StatuslineAutoPatcher.
   */
  statuslineAutoPatcher?: StatuslineAutoPatcher;
}

export interface PtyHolderInfo {
  cwd: string;
  pid: number;
  /**
   * Full ancestor chain from ptyRunner up to (and including) the
   * direct child of Ghostty. The daemon's session:jump tries each
   * pid in turn against Ghostty's `pid of focused terminal` so we
   * don't depend on knowing exactly which level Ghostty reports.
   */
  ancestorPids?: number[];
}

export interface DaemonServer {
  port: number;
  close: () => Promise<void>;
  /**
   * Send an event to every connected WebSocket subscriber. Exposed so
   * ancillary producers (e.g. PlanUsagePoller) can publish without going
   * through the stateStore.
   */
  broadcast: (event: WsEvent) => void;
  /**
   * Look up the registered PTY holder whose cwd matches the given
   * session's cwd. Returns undefined when no session is registered for
   * `sessionId` or no holder has matching cwd. Used by phase 6
   * `session:jump` so the daemon can map sessionId → shellPid → focus
   * the right Ghostty tab.
   */
  ptyHolderForSession: (sessionId: string) => PtyHolderInfo | undefined;
}

interface WsData {
  id: number;
}

export async function startServer(opts: ServerOptions): Promise<DaemonServer> {
  const { store } = opts;
  const version = opts.version ?? "0.0.0";
  const focusApp = opts.focusApp ?? runJump;
  const triggerWispr = opts.triggerWispr ?? ((action: TriggerAction) => runWisprTrigger(action));
  const triggerArrow = opts.triggerArrow ?? ((direction: ArrowDirection) => runArrowKey(direction));
  const statuslineAutoPatcher = opts.statuslineAutoPatcher ?? new StatuslineAutoPatcher();
  const sockets = new Set<ServerWebSocket<WsData>>();
  // Per-session PTY-holder registry. Populated when a `claudedeck
  // claude` process sends `pty-holder:register` over its WS. Keyed by
  // the ServerWebSocket so we can clean up on disconnect. Used to
  // find a matching holder when a plugin `permission:respond` arrives
  // so we can ALSO fire a `pty-write` into the local Claude PTY
  // (belt-and-suspenders alongside the hookSpecificOutput response).
  const ptyHolders = new Map<
    ServerWebSocket<WsData>,
    { cwd: string; pid: number; ancestorPids?: number[] }
  >();
  let nextWsId = 1;

  // Explicit sessionId → pty-holder linkage. Populated when a
  // pty-holder sends `pty-holder:link-session` (ptyRunner does this
  // after watching `~/.claude/projects/<cwd>/` and detecting the new
  // <sid>.jsonl file claude creates). Sessions without an entry here
  // intentionally do NOT participate in jump-to-tab, even if a
  // pty-holder exists with the same cwd — that fallback caused the
  // wrong-tab bug for desktop Claude Code sessions sharing a cwd
  // with a `claudedeck claude` invocation.
  const sessionToHolder = new Map<string, ServerWebSocket<WsData>>();

  const broadcast = (event: WsEvent): void => {
    const line = JSON.stringify(event);
    for (const ws of sockets) ws.send(line);
  };

  // Hoisted so the WS message handler (defined inside Bun.serve, below)
  // can call this on session:jump without a forward reference.
  // Strict linkage only — no cwd fallback. See sessionToHolder comment.
  const ptyHolderForSession = (sessionId: string): PtyHolderInfo | undefined => {
    const ws = sessionToHolder.get(sessionId);
    if (!ws) return undefined;
    return ptyHolders.get(ws);
  };

  // ClaudeDeck only manages Ghostty terminal sessions; the plugin
  // filters out unlinked sessions (Claude.app desktop conversations)
  // so they never get a slot. By the time session:jump arrives here,
  // the session is expected to have a linked pty-holder. If the link
  // somehow vanished between display and press, fall back to bare
  // Ghostty activate (empty ancestorPids → no tab pick).
  const computeJumpTarget = (sessionId: string): JumpTarget => {
    const linked = ptyHolderForSession(sessionId);
    return { kind: "ghostty-tab", ancestorPids: linked?.ancestorPids ?? [] };
  };

  // Enrich every session:update with `linked` (whether a pty-holder
  // has linked itself to this sessionId) before it goes out on the
  // wire. Plugin filters slots on this flag.
  store.on("event", (event: WsEvent) => {
    if (event.type === "session:update") {
      broadcast({
        type: "session:update",
        session: { ...event.session, linked: sessionToHolder.has(event.session.sessionId) },
      });
      return;
    }
    broadcast(event);
  });

  // Re-broadcast a session:update for `sid` whenever its linkage
  // changes (link-session arrives, holder disconnects). The session
  // object itself didn't change but the `linked` field did, and the
  // plugin needs to re-evaluate whether to render a slot.
  const rebroadcastLinkage = (sid: string): void => {
    const session = store.get(sid);
    if (!session) return;
    broadcast({
      type: "session:update",
      session: {
        sessionId: session.sessionId,
        cwd: session.cwd,
        state: session.state,
        startedAt: session.startedAt,
        lastActivityAt: session.lastActivityAt,
        hasPendingPermission: !!session.pendingPermission,
        linked: sessionToHolder.has(sid),
      },
    });
  };

  const server = Bun.serve<WsData, never>({
    hostname: opts.host,
    port: opts.port,

    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/ws") {
        const upgraded = srv.upgrade(req, { data: { id: nextWsId++ } });
        if (upgraded) return undefined;
        return new Response("websocket upgrade failed", { status: 400 });
      }

      if (path === "/health" && req.method === "GET") {
        return Response.json({ ok: true, sessions: store.list().length });
      }

      if (path.startsWith("/context/")) {
        if (req.method !== "POST") {
          return new Response("method not allowed", { status: 405 });
        }
        const sid = decodeURIComponent(path.slice("/context/".length));
        let payload: Record<string, unknown>;
        try {
          payload = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json({ error: "invalid JSON" }, { status: 400 });
        }
        const usage = parseContextUsageFromStatusline(payload);
        if (usage) {
          store.setContextUsage(sid, usage);
          console.log(
            `POST /context sid=${sid.slice(0, 8)} pct=${usage.percentUsed}% (${usage.used}/${usage.limit} ${usage.modelId})`,
          );
        } else {
          console.log(`POST /context sid=${sid.slice(0, 8)} parse-miss (no context_window field)`);
        }
        // Plan-usage push channel: same payload also carries
        // `rate_limits.{five_hour,seven_day}` once Claude Code v1.2.80+
        // ships them. Each Claude session caches its own snapshot at
        // session start (NOT a fresh read per turn), so different
        // sessions report different values for the same account-level
        // allowances. Aggregate across sessions before broadcasting —
        // see stateStore.getAggregatedPlanSnapshot() for the math.
        const incoming = parseRateLimitsFromStatusline(payload, Date.now());
        if (incoming) {
          store.recordStatuslineRateLimits(sid, incoming);
          const raw = incoming.metrics.map((m) => `${m.key}=${m.percentUsed}%`).join(" ");
          const aggregated = store.getAggregatedPlanSnapshot();
          if (aggregated) {
            const agg = aggregated.metrics.map((m) => `${m.key}=${m.percentUsed}%`).join(" ");
            console.log(
              `POST /context sid=${sid.slice(0, 8)} statusline-rate-limits ${raw} → broadcast ${agg}`,
            );
            broadcast({ type: "plan:update", snapshot: aggregated });
          }
        }
        return new Response(null, { status: 204 });
      }

      if (path.startsWith("/hooks/")) {
        if (req.method !== "POST") {
          return new Response("method not allowed", { status: 405 });
        }
        const event = decodeURIComponent(path.slice("/hooks/".length));
        let payload: Record<string, unknown>;
        try {
          payload = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json({ error: "invalid JSON" }, { status: 400 });
        }

        const sid = typeof payload.session_id === "string" ? payload.session_id : "?";
        console.log(`hook ${event} session=${sid.slice(0, 8)} subs=${sockets.size}`);

        // SessionStart is the canonical "new project might be here"
        // signal. The payload carries `cwd`; auto-patch its
        // settings.local.json if it doesn't already have our
        // statusLine forwarder. The patcher dedupes via an in-memory
        // Set so we don't re-read the file on every hook in a long
        // session. Wrapped in try because a patch error must NEVER
        // block hook delivery — that would break permission gating
        // for the entire daemon.
        if (event === "SessionStart") {
          const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
          try {
            statuslineAutoPatcher.maybePatch(cwd);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.log(`statusline auto-patch failed for cwd=${cwd}: ${msg}`);
          }
        }

        // All hooks fire-and-forget. Previously PreToolUse was held
        // up to 590s so hookSpecificOutput could gate Claude — but
        // that path conflicted with the new PTY keystroke injection
        // (Claude would receive BOTH the hook decision AND the `1\r`
        // keystroke, treating the keystroke as the next user message).
        //
        // New model: hook is observational only. Claude always shows
        // its y/n prompt for non-allowlisted tools, and the Stream
        // Deck press translates to a PTY write (handled when
        // permission:respond arrives via WS). One code path, no
        // race, Claude behaves identically to a human pressing 1/3.
        try {
          dispatchHook(event, payload, store);
        } catch {
          // Swallow so a bad payload never crashes the daemon.
        }
        return Response.json({ received: true });
      }

      return new Response("not found", { status: 404 });
    },

    websocket: {
      open(ws) {
        sockets.add(ws);
        console.log(`ws open id=${ws.data.id} (${sockets.size} total)`);
        const ready: WsEvent = { type: "daemon:ready", version };
        ws.send(JSON.stringify(ready));
        for (const session of store.list()) {
          ws.send(
            JSON.stringify({
              type: "session:update",
              session: { ...session, linked: sessionToHolder.has(session.sessionId) },
            }),
          );
        }
        // Replay pending permissions for sessions whose PreToolUse
        // arrived during a plugin disconnect window. Without this,
        // the plugin sees `hasPendingPermission=true` on a session:update
        // snapshot but has no `toolName` (which only came via the
        // original permission:pending event) — so Row 2 never lights up
        // for that session and the user's press has no target.
        for (const sessionId of store.list().map((s) => s.sessionId)) {
          const full = store.get(sessionId);
          if (full?.pendingPermission) {
            ws.send(
              JSON.stringify({
                type: "permission:pending",
                sessionId,
                permission: {
                  toolName: full.pendingPermission.toolName,
                  hookEventName: full.pendingPermission.hookEventName,
                },
              }),
            );
          }
        }
      },
      message(ws, message) {
        let cmd: WsCommand;
        try {
          cmd = JSON.parse(typeof message === "string" ? message : message.toString()) as WsCommand;
        } catch {
          return;
        }

        // PTY-holder registration: a `claudedeck claude` process
        // announcing it wraps claude in a PTY for this cwd/pid.
        // `shellPid` (optional) is the controlling shell ancestor —
        // matches Ghostty's AppleScript-reported terminal pid for
        // phase 6 jump-to-tab.
        if (cmd.type === "pty-holder:register") {
          ptyHolders.set(ws, {
            cwd: cmd.cwd,
            pid: cmd.pid,
            ancestorPids: cmd.ancestorPids,
          });
          console.log(
            `ws-cmd pty-holder:register id=${ws.data.id} cwd=${cmd.cwd} pid=${cmd.pid} ancestorPids=[${(cmd.ancestorPids ?? []).join(",")}]`,
          );
          return;
        }

        if (cmd.type === "pty-holder:link-session") {
          // Only honour the link if this WS is already registered as
          // a pty-holder; ignore otherwise so a random plugin can't
          // spoof a session-to-holder binding.
          const meta = ptyHolders.get(ws);
          if (!meta) return;
          sessionToHolder.set(cmd.sessionId, ws);
          // Auto-register the session if missing. Covers the
          // daemon-restart + ptyRunner-reconnect case: claude is
          // alive but only fires SessionEnd from this point (no
          // SessionStart, no UserPromptSubmit) until the user types
          // again, so the daemon would otherwise never learn this
          // session exists. Linkage tells us about a real, active
          // claude — register it so the slot appears.
          if (!store.get(cmd.sessionId)) {
            store.register({ sessionId: cmd.sessionId, cwd: meta.cwd });
            console.log(
              `auto-registered session sid=${cmd.sessionId.slice(0, 8)} cwd=${meta.cwd} (via link-session)`,
            );
          }
          console.log(
            `ws-cmd pty-holder:link-session sid=${cmd.sessionId.slice(0, 8)} id=${ws.data.id}`,
          );
          // Linkage changed → re-broadcast so the plugin learns to
          // start showing this session's slot (or update its render).
          rebroadcastLinkage(cmd.sessionId);
          return;
        }

        // Plugin permission:respond — run existing logic (writes the
        // hookSpecificOutput body to the held HTTP response), THEN
        // additionally route a `pty-write` to any PTY holder whose
        // cwd matches the target session's cwd. The two paths race;
        // whichever Claude acts on first wins. If Claude's still
        // waiting on the hook, the hookSpecificOutput wins. If
        // Claude already fell through to a terminal y/n prompt, the
        // pty-write wins (Claude receives "1\r" as user keystroke).
        if (cmd.type === "permission:respond") {
          handleCommand(cmd, store);
          routePtyWrite(
            { sessionId: cmd.sessionId, decision: cmd.decision, kind: cmd.kind },
            store,
            ptyHolders,
          );
          return;
        }

        // Plugin session:jump — surface the app where this session
        // lives. 3-tier routing:
        //   1. Linked pty-holder → focus Ghostty + matching tab.
        //   2. cwd has any pty-holder (e.g. `claudedeck claude --resume`
        //      where the watcher couldn't auto-link) → bare Ghostty
        //      activate, no tab pick.
        //   3. No holder for cwd → Claude.app (desktop conversation).
        // Pure side effect; doesn't change daemon state.
        if (cmd.type === "session:jump") {
          const target = computeJumpTarget(cmd.sessionId);
          console.log(
            `ws-cmd session:jump sid=${cmd.sessionId.slice(0, 8)} target=${target.kind}${
              target.kind === "ghostty-tab"
                ? ` ancestorPids=[${target.ancestorPids.join(",")}]`
                : ""
            }`,
          );
          focusApp(target);
          return;
        }

        // Stream Deck Wispr Flow key — synthesize the configured
        // macOS key code so Wispr Flow's global hotkey listener
        // starts dictation in the focused app. Pure side effect;
        // see wisprFlowTrigger.ts for the AppleScript shape and
        // README §Voice input for the user-facing setup.
        if (cmd.type === "wispr-flow:start") {
          console.log("ws-cmd wispr-flow:start");
          triggerWispr("start");
          return;
        }
        if (cmd.type === "wispr-flow:stop") {
          console.log("ws-cmd wispr-flow:stop");
          triggerWispr("stop");
          return;
        }
        if (cmd.type === "arrow:up") {
          console.log("ws-cmd arrow:up");
          triggerArrow("up");
          return;
        }
        if (cmd.type === "arrow:down") {
          console.log("ws-cmd arrow:down");
          triggerArrow("down");
          return;
        }
        if (cmd.type === "arrow:enter") {
          console.log("ws-cmd arrow:enter");
          triggerArrow("enter");
          return;
        }

        handleCommand(cmd, store);
      },
      close(ws) {
        sockets.delete(ws);
        ptyHolders.delete(ws);
        // Drop any session linkages owned by the closed socket so a
        // future session:jump for those ids doesn't return a dead
        // holder. Re-broadcast so plugin removes the slot.
        const orphanedSids: string[] = [];
        for (const [sid, holderWs] of sessionToHolder.entries()) {
          if (holderWs === ws) {
            sessionToHolder.delete(sid);
            orphanedSids.push(sid);
          }
        }
        for (const sid of orphanedSids) rebroadcastLinkage(sid);
        console.log(`ws close id=${ws.data.id} (${sockets.size} remaining)`);
      },
    },
  });

  const port = server.port;
  if (port === undefined) {
    throw new Error("Bun.serve did not return a port");
  }

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.stop(true);
        resolve();
      }),
    broadcast,
    ptyHolderForSession,
  };
}

/**
 * Map a plugin permission response to the keystroke Claude's
 * terminal prompt expects. Claude's PreToolUse prompt is:
 *
 *   > 1. Yes
 *     2. Yes, allow <tool> from this project
 *     3. No
 *
 * The plugin sends both `decision` and `kind`:
 * - kind="always"     → "2\r" (option 2 — adds to project allowlist)
 * - decision="allow"  → "1\r" (option 1 — single-call allow; covers
 *                              YES press and any caller that omits kind)
 * - decision="deny"   → "3\r" (option 3 — block)
 * - decision="ask"    → null  (let Claude handle the prompt normally)
 *
 * `kind` is checked before `decision` so a future kind can override
 * the keystroke independently of the policy decision (e.g. an
 * ALWAYS-DENY equivalent).
 */
function responseToKeystroke(
  decision: PermissionDecision,
  kind: PermissionKind | undefined,
): string | null {
  if (kind === "always") return "2\r";
  switch (decision) {
    case "allow":
      return "1\r";
    case "deny":
      return "3\r";
    case "ask":
      return null;
    default:
      return null;
  }
}

/**
 * Belt-and-suspenders: when a plugin permission:respond arrives,
 * find a matching PTY holder for the target session and forward the
 * keystroke. The daemon's hookSpecificOutput path already handles
 * the "Claude still waiting on hook" case; this path handles the
 * "Claude already fell through to terminal y/n" case. Exactly one of
 * them is Claude's actual input path at any given moment, but we
 * can't reliably detect which — so we fire both.
 *
 * Matching by cwd: bridge registration carries the cwd it was
 * started in. Hook payload also carries cwd. If multiple PTY
 * holders match (two `claudedeck claude` in the same folder),
 * send to all — unlikely to be a real scenario and "all get
 * the same keystroke" is harmless in practice.
 */
function routePtyWrite(
  cmd: { sessionId: string; decision: PermissionDecision; kind?: PermissionKind },
  store: StateStore,
  ptyHolders: Map<ServerWebSocket<WsData>, { cwd: string; pid: number }>,
): void {
  const data = responseToKeystroke(cmd.decision, cmd.kind);
  if (!data) return;

  const session = store.get(cmd.sessionId);
  if (!session) return;
  const targetCwd = session.cwd;
  if (!targetCwd) return;

  let sent = 0;
  for (const [ws, meta] of ptyHolders.entries()) {
    if (meta.cwd !== targetCwd) continue;
    const event: WsEvent = { type: "pty-write", sessionId: cmd.sessionId, data };
    try {
      ws.send(JSON.stringify(event));
      sent++;
    } catch {
      // holder disconnected mid-send; cleanup handled by close handler
    }
  }
  if (sent > 0) {
    console.log(
      `pty-write sid=${cmd.sessionId.slice(0, 8)} decision=${cmd.decision} kind=${cmd.kind ?? "-"} holders=${sent} cwd=${targetCwd}`,
    );
  }
}

function handleCommand(cmd: WsCommand, store: StateStore): void {
  switch (cmd.type) {
    case "session:focus":
      if (store.get(cmd.sessionId)) store.focus(cmd.sessionId);
      return;
    case "permission:respond": {
      const session = store.get(cmd.sessionId);
      const hasPending = !!session?.pendingPermission;
      console.log(
        `ws-cmd permission:respond sid=${cmd.sessionId.slice(0, 8)} decision=${cmd.decision} hasPending=${hasPending}`,
      );
      if (!session?.pendingPermission) return;
      // Kept for state-clearing side effect and so any legacy
      // callers tracking hasPending get notified. The respond
      // closure is a no-op under the new model (we don't hold HTTP
      // responses anymore — PreToolUse is fire-and-forget).
      session.pendingPermission.respond(cmd.decision, cmd.reason);
      // Reset state to "thinking" — if Claude actually runs the tool,
      // PostToolUse will overwrite. Needed so the slot doesn't stay
      // red indefinitely (slot color reads from session.state).
      store.update(cmd.sessionId, { pendingPermission: null, state: "thinking" });
      return;
    }
  }
}
