import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type DaemonServer,
  type JumpTarget,
  parseRateLimitsFromStatusline,
  startServer,
} from "./server";
import { StateStore } from "./stateStore";

let store: StateStore;
let server: DaemonServer;
let base: string;

beforeEach(async () => {
  store = new StateStore({ now: () => Date.now() });
  server = await startServer({ host: "127.0.0.1", port: 0, store });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  await server.close();
});

const postHook = (event: string, payload: unknown) =>
  fetch(`${base}/hooks/${event}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

describe("daemon HTTP server — /hooks/:event", () => {
  test("POST /hooks/SessionStart registers a session", async () => {
    const res = await postHook("SessionStart", { session_id: "s1", cwd: "/tmp/a" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { received: boolean };
    expect(body.received).toBe(true);
    expect(store.get("s1")?.state).toBe("idle");
  });

  test("POST /hooks/UserPromptSubmit transitions to thinking", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/a" });
    await postHook("UserPromptSubmit", { session_id: "s1" });
    expect(store.get("s1")?.state).toBe("thinking");
  });

  test("POST /hooks/:event with malformed JSON returns 400 and does not crash", async () => {
    const res = await fetch(`${base}/hooks/SessionStart`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(400);
    // Server still usable afterwards.
    await postHook("SessionStart", { session_id: "s2", cwd: "/b" });
    expect(store.get("s2")).toBeDefined();
  });

  test("POST /hooks/UnknownEvent auto-registers the session with idle state (permissive)", async () => {
    const res = await postHook("WhoKnows", { session_id: "s1", cwd: "/tmp/u" });
    expect(res.status).toBe(200);
    const session = store.get("s1");
    expect(session?.state).toBe("idle");
    expect(session?.cwd).toBe("/tmp/u");
  });

  test("GET /hooks/SessionStart returns 405", async () => {
    const res = await fetch(`${base}/hooks/SessionStart`);
    expect(res.status).toBe(405);
  });
});

describe("daemon HTTP server — /health", () => {
  test("GET /health reports session count", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/a" });
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; sessions: number };
    expect(body.ok).toBe(true);
    expect(body.sessions).toBe(1);
  });
});

describe("daemon HTTP server — /ws", () => {
  test("WebSocket connects and receives daemon:ready on open", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const firstMessage = await new Promise<string>((resolve, reject) => {
      ws.addEventListener("message", (e) => resolve(String(e.data)), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const parsed = JSON.parse(firstMessage) as { type: string };
    expect(parsed.type).toBe("daemon:ready");
    ws.close();
  });

  test("WebSocket receives session:update events triggered by hook POST", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.addEventListener("message", (e) => messages.push(String(e.data)));
    await postHook("SessionStart", { session_id: "s1", cwd: "/a" });
    // Allow the event loop to flush
    await new Promise((r) => setTimeout(r, 50));
    const types = messages.map((m) => (JSON.parse(m) as { type: string }).type);
    expect(types).toContain("session:update");
    ws.close();
  });

  test("WebSocket receives permission:pending for PreToolUse", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.addEventListener("message", (e) => messages.push(String(e.data)));
    await postHook("SessionStart", { session_id: "s1", cwd: "/a" });
    await postHook("PreToolUse", {
      session_id: "s1",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    await new Promise((r) => setTimeout(r, 50));
    const types = messages.map((m) => (JSON.parse(m) as { type: string }).type);
    expect(types).toContain("permission:pending");
    ws.close();
  });

  test("PreToolUse is fire-and-forget: returns {received:true} immediately, no hookSpecificOutput", async () => {
    // Under the new PTY-write model, daemon no longer holds the hook
    // HTTP response to inject hookSpecificOutput. Claude always shows
    // its terminal y/n prompt; the Stream Deck press sends a pty-write
    // event to any connected pty-holder instead. HTTP response is
    // cosmetically `{received:true}` for every event type.
    await postHook("SessionStart", { session_id: "s1", cwd: "/a" });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const started = Date.now();
    const res = await postHook("PreToolUse", {
      session_id: "s1",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    const elapsed = Date.now() - started;
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      hookSpecificOutput?: Record<string, unknown>;
      received?: boolean;
    };
    expect(body.hookSpecificOutput).toBeUndefined();
    expect(body.received).toBe(true);
    // Response lands fast — no held response, no timers.
    expect(elapsed).toBeLessThan(200);
    ws.close();
  });

  test("PreToolUse with no subscribers: returns immediately (no blocking)", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/a" });
    const started = Date.now();
    const res = await postHook("PreToolUse", {
      session_id: "s1",
      tool_name: "Bash",
      tool_input: {},
    });
    const elapsed = Date.now() - started;
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      hookSpecificOutput?: Record<string, unknown>;
      received?: boolean;
    };
    expect(body.hookSpecificOutput).toBeUndefined();
    expect(body.received).toBe(true);
    // If the timeout gate wasn't skipped, this would be >= 100ms.
    expect(elapsed).toBeLessThan(100);
  });

  test("WebSocket focus command updates store", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    await postHook("SessionStart", { session_id: "s1", cwd: "/a" });
    ws.send(JSON.stringify({ type: "session:focus", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(store.getFocused()).toBe("s1");
    ws.close();
  });
});

describe("daemon HTTP server — pty-write keystroke routing", () => {
  /**
   * Helper: open a WS as a pty-holder for `cwd`, then a second WS as
   * the plugin. Returns both plus a promise that resolves with the
   * first pty-write event the holder receives.
   */
  async function setupHolderAndPlugin(cwd: string): Promise<{
    holder: WebSocket;
    plugin: WebSocket;
    nextPtyWrite: Promise<{ data: string; sessionId: string }>;
  }> {
    const holder = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      holder.addEventListener("open", () => resolve(), { once: true });
      holder.addEventListener("error", reject, { once: true });
    });
    holder.send(JSON.stringify({ type: "pty-holder:register", cwd, pid: 4242 }));

    const nextPtyWrite = new Promise<{ data: string; sessionId: string }>((resolve) => {
      holder.addEventListener("message", (e) => {
        const parsed = JSON.parse(String(e.data)) as {
          type: string;
          data?: string;
          sessionId?: string;
        };
        if (
          parsed.type === "pty-write" &&
          typeof parsed.data === "string" &&
          typeof parsed.sessionId === "string"
        ) {
          resolve({ data: parsed.data, sessionId: parsed.sessionId });
        }
      });
    });

    const plugin = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      plugin.addEventListener("open", () => resolve(), { once: true });
      plugin.addEventListener("error", reject, { once: true });
    });

    return { holder, plugin, nextPtyWrite };
  }

  test("permission:respond decision=allow sends 1\\r to matching pty-holder", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/p" });
    await postHook("PreToolUse", { session_id: "s1", tool_name: "Bash", tool_input: {} });
    const { holder, plugin, nextPtyWrite } = await setupHolderAndPlugin("/p");
    plugin.send(JSON.stringify({ type: "permission:respond", sessionId: "s1", decision: "allow" }));
    const ev = await nextPtyWrite;
    expect(ev.data).toBe("1\r");
    expect(ev.sessionId).toBe("s1");
    holder.close();
    plugin.close();
  });

  test("permission:respond decision=deny sends 3\\r to matching pty-holder", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/p" });
    await postHook("PreToolUse", { session_id: "s1", tool_name: "Bash", tool_input: {} });
    const { holder, plugin, nextPtyWrite } = await setupHolderAndPlugin("/p");
    plugin.send(JSON.stringify({ type: "permission:respond", sessionId: "s1", decision: "deny" }));
    const ev = await nextPtyWrite;
    expect(ev.data).toBe("3\r");
    holder.close();
    plugin.close();
  });

  test("permission:respond kind=always sends 2\\r (option 2: allow future from project)", async () => {
    // ALWAYS press carries decision="allow" (same as YES) but `kind:"always"`
    // distinguishes it. Daemon must map kind="always" → "2\r" so Claude's
    // terminal prompt selects "Yes, allow <tool> from this project" instead
    // of single-call "Yes" (option 1).
    await postHook("SessionStart", { session_id: "s1", cwd: "/p" });
    await postHook("PreToolUse", { session_id: "s1", tool_name: "Bash", tool_input: {} });
    const { holder, plugin, nextPtyWrite } = await setupHolderAndPlugin("/p");
    plugin.send(
      JSON.stringify({
        type: "permission:respond",
        sessionId: "s1",
        decision: "allow",
        kind: "always",
      }),
    );
    const ev = await nextPtyWrite;
    expect(ev.data).toBe("2\r");
    holder.close();
    plugin.close();
  });

  test("permission:respond kind=yes still sends 1\\r (explicit yes is same as default)", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/p" });
    await postHook("PreToolUse", { session_id: "s1", tool_name: "Bash", tool_input: {} });
    const { holder, plugin, nextPtyWrite } = await setupHolderAndPlugin("/p");
    plugin.send(
      JSON.stringify({
        type: "permission:respond",
        sessionId: "s1",
        decision: "allow",
        kind: "yes",
      }),
    );
    const ev = await nextPtyWrite;
    expect(ev.data).toBe("1\r");
    holder.close();
    plugin.close();
  });
});

describe("daemon HTTP server — session:jump → 3-tier app focus", () => {
  /**
   * Override the per-test server with one that captures focusApp
   * targets so we can assert on the routing decision without spawning
   * osascript.
   */
  let focusCalls: JumpTarget[] = [];

  beforeEach(async () => {
    focusCalls = [];
    await server.close();
    server = await startServer({
      host: "127.0.0.1",
      port: 0,
      store,
      focusApp: (target) => focusCalls.push(target),
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  async function openSocket(): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return ws;
  }

  test("linked pty-holder → ghostty-tab with ancestorPids", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/proj-a" });
    const holder = await openSocket();
    holder.send(
      JSON.stringify({
        type: "pty-holder:register",
        cwd: "/proj-a",
        pid: 4242,
        ancestorPids: [4242, 4001, 1093],
      }),
    );
    holder.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    const plugin = await openSocket();
    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(focusCalls).toEqual([{ kind: "ghostty-tab", ancestorPids: [4242, 4001, 1093] }]);
    holder.close();
    plugin.close();
  });

  test("unlinked session falls back to bare Ghostty activate (empty ancestorPids)", async () => {
    // Plugin filters unlinked sessions out of slots, so they shouldn't
    // even be pressable. But if a stray session:jump arrives (race
    // between unlink and press), we still route to Ghostty — empty
    // ancestorPids = bare activate at the AS level, no tab pick.
    await postHook("SessionStart", { session_id: "ghost", cwd: "/proj-a" });
    const plugin = await openSocket();
    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "ghost" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(focusCalls).toEqual([{ kind: "ghostty-tab", ancestorPids: [] }]);
    plugin.close();
  });

  test("unknown session → bare Ghostty activate (graceful default)", async () => {
    const plugin = await openSocket();
    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "phantom" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(focusCalls).toEqual([{ kind: "ghostty-tab", ancestorPids: [] }]);
    plugin.close();
  });

  test("link-session from a non-pty-holder ws is ignored (spoof guard)", async () => {
    // A plugin (not registered as a pty-holder) tries to claim session
    // s1. Daemon must drop the link; subsequent session:jump for s1
    // should NOT see a linked holder. Routing falls through to bare
    // Ghostty activate.
    await postHook("SessionStart", { session_id: "s1", cwd: "/proj-a" });
    const plugin = await openSocket();
    plugin.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(focusCalls).toEqual([{ kind: "ghostty-tab", ancestorPids: [] }]);
    plugin.close();
  });

  test("when holder disconnects, its session linkages are cleared", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/proj-a" });
    const holder = await openSocket();
    holder.send(
      JSON.stringify({
        type: "pty-holder:register",
        cwd: "/proj-a",
        pid: 4242,
        ancestorPids: [4242, 4001, 1093],
      }),
    );
    holder.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));
    holder.close();
    // Wait for close handler.
    await new Promise((r) => setTimeout(r, 50));

    const plugin = await openSocket();
    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    // Holder gone → no link → bare Ghostty activate.
    expect(focusCalls).toEqual([{ kind: "ghostty-tab", ancestorPids: [] }]);
    plugin.close();
  });
});

describe("daemon HTTP server — wispr-flow start/stop", () => {
  let actions: string[] = [];

  beforeEach(async () => {
    actions = [];
    await server.close();
    server = await startServer({
      host: "127.0.0.1",
      port: 0,
      store,
      triggerWispr: (action: "start" | "stop") => {
        actions.push(action);
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  test("wispr-flow:start dispatches the start callback", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(JSON.stringify({ type: "wispr-flow:start" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(actions).toEqual(["start"]);
    ws.close();
  });

  test("wispr-flow:stop dispatches the stop callback", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(JSON.stringify({ type: "wispr-flow:stop" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(actions).toEqual(["stop"]);
    ws.close();
  });

  test("a press-and-release sends start then stop in order", async () => {
    // Mirrors Stream Deck's keyDown → keyUp lifecycle for the
    // push-to-talk UX (hold to dictate, release to stop).
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(JSON.stringify({ type: "wispr-flow:start" }));
    ws.send(JSON.stringify({ type: "wispr-flow:stop" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(actions).toEqual(["start", "stop"]);
    ws.close();
  });
});

describe("daemon HTTP server — pty-holder ancestorPids registration", () => {
  test("ptyHolderForSession returns undefined when no holder registered", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/x" });
    expect(server.ptyHolderForSession("s1")).toBeUndefined();
  });

  test("ptyHolderForSession returns undefined for unknown session", () => {
    expect(server.ptyHolderForSession("does-not-exist")).toBeUndefined();
  });

  test("pty-holder:register + link-session exposes ancestorPids via ptyHolderForSession", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/x" });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(
      JSON.stringify({
        type: "pty-holder:register",
        cwd: "/x",
        pid: 4242,
        ancestorPids: [4242, 4001, 1093],
      }),
    );
    ws.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "s1" }));
    // Allow the register + link to flush through the WS message handler.
    await new Promise((r) => setTimeout(r, 50));
    const holder = server.ptyHolderForSession("s1");
    expect(holder).toBeDefined();
    expect(holder?.cwd).toBe("/x");
    expect(holder?.pid).toBe(4242);
    expect(holder?.ancestorPids).toEqual([4242, 4001, 1093]);
    ws.close();
  });

  test("pty-holder:register without link-session does NOT bind via cwd match", async () => {
    // The wrong-tab bug: a holder registered with the same cwd as a
    // session must not be auto-bound to it. The link-session handshake
    // is the only legitimate way to bind.
    await postHook("SessionStart", { session_id: "s1", cwd: "/x" });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(
      JSON.stringify({
        type: "pty-holder:register",
        cwd: "/x",
        pid: 4242,
        ancestorPids: [4242, 4001, 1093],
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(server.ptyHolderForSession("s1")).toBeUndefined();
    ws.close();
  });
});

describe("daemon HTTP server — link-session auto-registers missing sessions", () => {
  test("link-session for an unknown sessionId auto-registers it with the holder's cwd", async () => {
    // Recovery scenario: daemon was restarted while a `claudedeck claude`
    // was alive. ptyRunner reconnects, sends pty-holder:register +
    // pty-holder:link-session, but no SessionStart hook fires for the
    // already-running claude. Without auto-register, daemon would never
    // learn the session exists and the slot would never appear.
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(
      JSON.stringify({
        type: "pty-holder:register",
        cwd: "/recovered/proj",
        pid: 5555,
        ancestorPids: [5555, 5554],
      }),
    );
    ws.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "recovered-sid" }));
    await new Promise((r) => setTimeout(r, 50));

    const session = store.get("recovered-sid");
    expect(session).toBeDefined();
    expect(session?.cwd).toBe("/recovered/proj");
    expect(session?.state).toBe("idle");
    ws.close();
  });

  test("link-session for an existing sessionId leaves the existing record intact", async () => {
    // The session is already in the store (e.g. SessionStart fired
    // earlier). link-session must not overwrite its state — it just
    // adds the linkage.
    await postHook("SessionStart", { session_id: "s1", cwd: "/orig" });
    await postHook("UserPromptSubmit", { session_id: "s1" });
    expect(store.get("s1")?.state).toBe("thinking");

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    // Holder reports a different cwd — auto-register should NOT happen
    // (session already exists), so cwd stays /orig not /different.
    ws.send(
      JSON.stringify({
        type: "pty-holder:register",
        cwd: "/different",
        pid: 7777,
      }),
    );
    ws.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    const session = store.get("s1");
    expect(session?.cwd).toBe("/orig");
    expect(session?.state).toBe("thinking");
    ws.close();
  });

  test("link-session from a non-pty-holder does NOT auto-register (spoof guard preserved)", async () => {
    // Even if a stranger sends link-session, daemon must drop it.
    // The auto-register codepath only runs after the holder check.
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    // No pty-holder:register here.
    ws.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "spoofed" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(store.get("spoofed")).toBeUndefined();
    ws.close();
  });
});

describe("parseRateLimitsFromStatusline", () => {
  test("returns null when payload has no rate_limits field", () => {
    expect(parseRateLimitsFromStatusline({}, 1000)).toBeNull();
    expect(parseRateLimitsFromStatusline({ context_window: {} }, 1000)).toBeNull();
  });

  test("returns null when rate_limits is not an object", () => {
    expect(parseRateLimitsFromStatusline({ rate_limits: "no" }, 1000)).toBeNull();
    expect(parseRateLimitsFromStatusline({ rate_limits: null }, 1000)).toBeNull();
  });

  test("returns null when rate_limits is empty (no parseable buckets)", () => {
    expect(parseRateLimitsFromStatusline({ rate_limits: {} }, 1000)).toBeNull();
  });

  test("returns null when buckets exist but have no used_percentage", () => {
    expect(
      parseRateLimitsFromStatusline({ rate_limits: { five_hour: { resets_at: 123 } } }, 1000),
    ).toBeNull();
  });

  test("builds 5h metric from five_hour bucket; preserves Unix ms reset time", () => {
    const snap = parseRateLimitsFromStatusline(
      {
        rate_limits: { five_hour: { used_percentage: 42, resets_at: 1746920100 } },
      },
      9999,
    );
    expect(snap).not.toBeNull();
    if (!snap) return;
    expect(snap.fetchedAt).toBe(9999);
    expect(snap.metrics).toEqual([
      { key: "fiveHour", label: "5h session", percentUsed: 42, resetAt: 1_746_920_100_000 },
    ]);
  });

  test("builds 7d metric from seven_day bucket alongside 5h", () => {
    const snap = parseRateLimitsFromStatusline(
      {
        rate_limits: {
          five_hour: { used_percentage: 10, resets_at: 100 },
          seven_day: { used_percentage: 65.7, resets_at: 999 },
        },
      },
      0,
    );
    expect(snap?.metrics.length).toBe(2);
    expect(snap?.metrics[0]?.key).toBe("fiveHour");
    expect(snap?.metrics[1]?.key).toBe("sevenDay");
    // 65.7 rounded → 66
    expect(snap?.metrics[1]?.percentUsed).toBe(66);
    expect(snap?.metrics[1]?.resetAt).toBe(999_000);
  });

  test("clamps used_percentage to 0-100 range", () => {
    const snap = parseRateLimitsFromStatusline(
      { rate_limits: { five_hour: { used_percentage: 150 } } },
      0,
    );
    expect(snap?.metrics[0]?.percentUsed).toBe(100);
    const negSnap = parseRateLimitsFromStatusline(
      { rate_limits: { five_hour: { used_percentage: -10 } } },
      0,
    );
    expect(negSnap?.metrics[0]?.percentUsed).toBe(0);
  });

  test("resetAt is null when resets_at missing or not a number", () => {
    const snap = parseRateLimitsFromStatusline(
      { rate_limits: { five_hour: { used_percentage: 5 } } },
      0,
    );
    expect(snap?.metrics[0]?.resetAt).toBeNull();
  });
});

describe("daemon HTTP server — /context/:sid statusline → plan:update broadcast", () => {
  test("posting statusline payload with rate_limits broadcasts plan:update on WS", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const received: unknown[] = [];
    ws.addEventListener("message", (e) => received.push(JSON.parse(String(e.data))));

    await fetch(`${base}/context/sess-abc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 51, resets_at: 1746920100 },
          seven_day: { used_percentage: 25, resets_at: 1747526400 },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 50));

    const planUpdates = received.filter(
      (m): m is { type: "plan:update"; snapshot: { metrics: unknown[] } } =>
        typeof m === "object" &&
        m !== null &&
        "type" in m &&
        (m as { type: string }).type === "plan:update",
    );
    expect(planUpdates.length).toBe(1);
    expect(planUpdates[0]?.snapshot.metrics.length).toBe(2);

    // Side effect: stateStore captures it for the poller's freshness gate.
    expect(store.getLastStatuslineRateLimitsAt()).toBeGreaterThan(0);
    expect(store.getAggregatedPlanSnapshot()?.metrics.length).toBe(2);
    ws.close();
  });

  test("posting context_window without rate_limits does NOT broadcast plan:update", async () => {
    // Register the session so setContextUsage actually persists.
    store.register({ sessionId: "sess-only-ctx", cwd: "/tmp" });

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const received: unknown[] = [];
    ws.addEventListener("message", (e) => received.push(JSON.parse(String(e.data))));

    await fetch(`${base}/context/sess-only-ctx`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        context_window: {
          context_window_size: 200000,
          used_percentage: 30,
          total_input_tokens: 60000,
        },
        model_id: "claude-opus",
      }),
    });
    await new Promise((r) => setTimeout(r, 50));

    const planUpdates = received.filter(
      (m): m is { type: string } =>
        typeof m === "object" &&
        m !== null &&
        "type" in m &&
        (m as { type: string }).type === "plan:update",
    );
    expect(planUpdates.length).toBe(0);
    expect(store.getLastStatuslineRateLimitsAt()).toBe(0);
    ws.close();
  });

  test("aggregates across sessions — broadcasts MAX percentUsed across all known sessions", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const received: {
      type: string;
      snapshot?: { metrics: { key: string; percentUsed: number }[] };
    }[] = [];
    ws.addEventListener("message", (e) => received.push(JSON.parse(String(e.data))));

    // Session A pushes a 12% snapshot (stale cache from session start)
    await fetch(`${base}/context/sess-A`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 12, resets_at: 1_746_920_100 } },
      }),
    });
    // Session B pushes 44% (newer cache)
    await fetch(`${base}/context/sess-B`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 44, resets_at: 1_746_920_100 } },
      }),
    });
    // Session C pushes 74% (newest cache — truest current value)
    await fetch(`${base}/context/sess-C`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 74, resets_at: 1_746_920_100 } },
      }),
    });
    await new Promise((r) => setTimeout(r, 50));

    const planUpdates = received.filter((m) => m.type === "plan:update");
    expect(planUpdates.length).toBe(3); // one per push
    // Each broadcast contains the AGGREGATED view at the time of the push.
    expect(planUpdates[0]?.snapshot?.metrics[0]?.percentUsed).toBe(12); // only A known
    expect(planUpdates[1]?.snapshot?.metrics[0]?.percentUsed).toBe(44); // A+B → max(12,44)
    expect(planUpdates[2]?.snapshot?.metrics[0]?.percentUsed).toBe(74); // A+B+C → max(12,44,74)
    ws.close();
  });
});
