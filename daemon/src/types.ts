export type SessionState = "idle" | "thinking" | "tool" | "permission-pending" | "done" | "error";

export interface PendingPermission {
  toolName: string;
  toolInput: unknown;
  hookEventName: string;
  respond: (decision: PermissionDecision, reason?: string) => void;
}

export type PermissionDecision = "allow" | "deny" | "ask";

/**
 * Which Stream Deck Row 2 key the user pressed. Distinguishes the two
 * "allow" buttons (single-call YES vs project-allowlist ALWAYS) so the
 * daemon can map them to different keystrokes (`1\r` vs `2\r`) on
 * Claude's terminal y/n prompt. Optional on the wire for backward
 * compatibility — older plugin builds that omit it default to YES.
 */
export type PermissionKind = "yes" | "no" | "always";

/**
 * Context-window utilization for a single Claude Code session.
 * Sourced from Claude Code's statusline JSON (`context_window` field
 * — see https://code.claude.com/docs/en/statusline). Posted to the
 * daemon by a tiny statusline shell wrapper that pipes stdin to
 * `POST /context/:sessionId` on each turn.
 *
 * Why we use the statusline path instead of tail-reading session
 * jsonl: Claude Code's statusline already does the token math
 * (handles 1M context variant, prompt-cache aggregation, sub-agent
 * attribution) identically to the `/context` command. Forwarding
 * pre-computed values is one HTTP route vs ~3 days of jsonl-parsing
 * edge cases.
 */
export interface ContextUsage {
  /** Tokens consumed in the current request's prompt (input + cache). */
  used: number;
  /** Model's context window size (e.g. 200000 or 1000000). */
  limit: number;
  /** Pre-computed by Claude Code: 0–100, integer. */
  percentUsed: number;
  /** e.g. `claude-opus-4-7`. */
  modelId: string;
  /** Unix ms when this snapshot was received from statusline. */
  fetchedAt: number;
}

export interface Session {
  sessionId: string;
  cwd: string;
  state: SessionState;
  startedAt: number;
  lastActivityAt: number;
  pendingPermission?: PendingPermission;
  contextUsage?: ContextUsage;
}

export interface SessionSnapshot {
  sessionId: string;
  cwd: string;
  state: SessionState;
  startedAt: number;
  lastActivityAt: number;
  hasPendingPermission: boolean;
  /**
   * True when the daemon has received a `pty-holder:link-session` for
   * this sessionId — i.e., a `claudedeck claude` running in Ghostty
   * has claimed it. Plugin uses this to filter slots: only sessions
   * actually running in Ghostty get a Stream Deck slot. Sessions
   * known to the daemon (via hooks) but never linked are typically
   * Claude.app desktop conversations, which the user has explicitly
   * said should NOT appear on Stream Deck.
   */
  linked: boolean;
  /** Latest statusline-reported context window fill, if any. */
  contextUsage?: ContextUsage;
}

export interface PendingPermissionSnapshot {
  toolName: string;
  hookEventName: string;
}

/**
 * `weeklyOther` is a catch-all for any weekly bucket Anthropic
 * surfaces that we haven't explicitly mapped yet (e.g. Claude
 * Design's weekly limit, which we only learned about post-PR #49).
 * Surfaced via the generic pass in `claudeAiFetcher.ts`. Once a
 * specific bucket has been observed and named in production logs
 * it gets promoted to a first-class key here.
 */
export type PlanMetricKey = "fiveHour" | "sevenDay" | "extraUsage" | "weeklyOther";

export interface PlanMetric {
  key: PlanMetricKey;
  /** Human label, e.g. "5h session". */
  label: string;
  /** 0–100. */
  percentUsed: number;
  /** Unix ms when the allowance resets, or null if not applicable. */
  resetAt: number | null;
  detail?: string;
}

export interface PlanUsageSnapshot {
  metrics: PlanMetric[];
  fetchedAt: number;
}

export type WsEvent =
  | { type: "session:update"; session: SessionSnapshot }
  | { type: "session:remove"; sessionId: string }
  | { type: "session:focus"; sessionId: string }
  | {
      type: "permission:pending";
      sessionId: string;
      permission: PendingPermissionSnapshot;
    }
  | {
      type: "permission:resolved";
      sessionId: string;
      decision: PermissionDecision;
    }
  | { type: "daemon:ready"; version: string }
  | { type: "plan:update"; snapshot: PlanUsageSnapshot }
  | { type: "plan:error"; reason: string }
  /**
   * Daemon → PTY-holder: inject raw keystroke into the Claude PTY
   * that a `claudedeck claude` invocation is wrapping. Sent in
   * response to a plugin `permission:respond` command. The PTY
   * holder writes `data` to its local PTY, which Claude sees as
   * user keyboard input (e.g. `"1\r"` selects option 1 on Claude's
   * y/n terminal prompt). Belt-and-suspenders alongside the
   * existing `hookSpecificOutput` reply so it works whether Claude
   * is still waiting on the hook or has already fallen through to
   * a terminal prompt.
   */
  | { type: "pty-write"; sessionId: string; data: string };

export type WsCommand =
  | { type: "session:focus"; sessionId: string }
  /**
   * Plugin → daemon: bring Ghostty to the foreground and select the
   * tab where this Claude session is running. Pure side-effect on the
   * daemon (no state change) — distinct from `session:focus` which
   * tracks plugin-internal focus state. Sent on Row 0 slot press
   * alongside `session:focus` so the user can be in any other app
   * and still jump straight to the right Ghostty tab.
   */
  | { type: "session:jump"; sessionId: string }
  | {
      type: "permission:respond";
      sessionId: string;
      decision: PermissionDecision;
      reason?: string;
      /**
       * Disambiguates the two "allow" presses. Omitted or "yes" → `1\r`
       * (single-call). "always" → `2\r` (Claude's option 2: allow tool
       * from this project). "no" → `3\r`. The decision field is kept
       * for legacy callers and for non-keystroke uses (state-clearing,
       * audit logs, future allowlist edits).
       */
      kind?: PermissionKind;
    }
  /**
   * PTY-holder → daemon: announce this WS connection is a
   * `claudedeck claude` process wrapping claude in a PTY. Daemon
   * records cwd/pid for later routing of `pty-write` events when
   * a plugin sends `permission:respond` and no HTTP hook is
   * still held for that session.
   *
   * `ancestorPids` is the full process ancestor chain from the
   * ptyRunner up to (and including) the direct child of Ghostty.
   * Used by phase 6 (jump-to-tab): Ghostty's AS dictionary reports
   * `pid of focused terminal` as the foreground process group
   * leader, which can be ptyRunner / bun / bash / zsh depending on
   * what's currently running. Daemon matches Ghostty's reported
   * pid against ANY entry in this list, so it works regardless of
   * which level Ghostty surfaces.
   *
   * Optional for backward compat with older ptyRunners.
   */
  | {
      type: "pty-holder:register";
      cwd: string;
      pid: number;
      ancestorPids?: number[];
    }
  /**
   * PTY-holder → daemon: announce that the WS connection (already
   * registered via `pty-holder:register`) belongs to claude session
   * `sessionId`. Sent by ptyRunner once it detects the new session
   * file claude creates in `~/.claude/projects/<cwd>/<sid>.jsonl`.
   *
   * This gives the daemon a 1:1 sessionId → pty-holder map for
   * jump-to-tab. Without it, daemon falls back to cwd matching,
   * which is ambiguous when multiple sessions share a cwd (desktop
   * Claude Code + claudedeck claude in same project, multi-pane,
   * etc.) and can jump to the wrong tab.
   */
  | {
      type: "pty-holder:link-session";
      sessionId: string;
    }
  /**
   * Plugin → daemon: open Wispr Flow's hands-free deeplink for
   * push-to-talk semantics. `start` on Stream Deck `onKeyDown`,
   * `stop` on `onKeyUp` — daemon spawns
   * `open -g wispr-flow://(start|stop)-hands-free`. The user
   * experience is "press-and-hold to dictate, release to stop",
   * matching Wispr Flow's own `Fn` push-to-talk muscle memory.
   *
   * Why two messages instead of one toggle: daemon can't observe
   * Wispr Flow's running state, so it can't reliably alternate
   * between start and stop on its own. Letting the plugin's keyDown
   * / keyUp drive the URL keeps the state machine on the human's
   * side, where it belongs.
   */
  | { type: "wispr-flow:start" }
  | { type: "wispr-flow:stop" }
  /**
   * Plugin → daemon: synthesize a keystroke into whatever app
   * currently has focus (typically Ghostty + Claude Code). Lets the
   * user scroll Claude Code's option-list prompts and submit
   * messages from the Stream Deck without alt-tabbing to the
   * terminal. Plain keys aren't hotkeys — they go straight to the
   * focused window via the OS input dispatch, no WindowServer
   * hotkey filter to fight.
   */
  | { type: "arrow:up" }
  | { type: "arrow:down" }
  | { type: "arrow:enter" };

// Default LRU cap on tracked Claude Code sessions. Matches the
// shipped Stream Deck profile, which arranges five slot keys
// across row 0 only (was 10 across rows 0+1). Users can still bump
// it via `[sessions] max = N` in `~/.claudedeck/config.toml`.
export const MAX_SESSIONS = 5;
