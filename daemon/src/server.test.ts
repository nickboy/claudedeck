import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type DaemonServer, startServer } from "./server";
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

describe("daemon HTTP server — session:jump → focusGhostty", () => {
  /**
   * Override the per-test server with one that captures focusGhostty
   * calls so we can assert on the ancestorPids the daemon picks without
   * actually spawning osascript.
   */
  let focusCalls: Array<number[] | undefined> = [];

  beforeEach(async () => {
    focusCalls = [];
    await server.close();
    server = await startServer({
      host: "127.0.0.1",
      port: 0,
      store,
      focusGhostty: (ancestorPids) => focusCalls.push(ancestorPids),
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  test("session:jump on a session linked to a pty-holder forwards its ancestorPids", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/proj-a" });
    const holder = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      holder.addEventListener("open", () => resolve(), { once: true });
      holder.addEventListener("error", reject, { once: true });
    });
    holder.send(
      JSON.stringify({
        type: "pty-holder:register",
        cwd: "/proj-a",
        pid: 4242,
        ancestorPids: [4242, 4001, 1093],
      }),
    );
    // Explicitly link this holder to session s1 — without this, the
    // daemon must NOT auto-bind via cwd matching (the bug we fixed).
    holder.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    const plugin = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      plugin.addEventListener("open", () => resolve(), { once: true });
      plugin.addEventListener("error", reject, { once: true });
    });
    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(focusCalls).toEqual([[4242, 4001, 1093]]);
    holder.close();
    plugin.close();
  });

  test("session:jump with NO link (only cwd match available) calls focuser with undefined", async () => {
    // This is the wrong-tab bug: a pty-holder shares the session's cwd
    // but never linked itself to that session_id. Old code would jump to
    // that holder's tab anyway, surprising the user. New code refuses
    // to guess and falls through to bare activate (focuser receives undefined).
    await postHook("SessionStart", { session_id: "desktop-app-session", cwd: "/proj-a" });
    const holder = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      holder.addEventListener("open", () => resolve(), { once: true });
      holder.addEventListener("error", reject, { once: true });
    });
    holder.send(
      JSON.stringify({
        type: "pty-holder:register",
        cwd: "/proj-a",
        pid: 4242,
        ancestorPids: [4242, 4001, 1093],
      }),
    );
    // NOTE: NO link-session message — holder belongs to a different
    // session that the desktop app happens to share a cwd with.
    await new Promise((r) => setTimeout(r, 50));

    const plugin = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      plugin.addEventListener("open", () => resolve(), { once: true });
      plugin.addEventListener("error", reject, { once: true });
    });
    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "desktop-app-session" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(focusCalls).toEqual([undefined]);
    holder.close();
    plugin.close();
  });

  test("session:jump for an unknown session calls focuser with undefined (graceful)", async () => {
    const plugin = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      plugin.addEventListener("open", () => resolve(), { once: true });
      plugin.addEventListener("error", reject, { once: true });
    });
    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "does-not-exist" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(focusCalls).toEqual([undefined]);
    plugin.close();
  });

  test("link-session from a non-pty-holder ws is ignored (spoof guard)", async () => {
    // A plugin (not registered as a pty-holder) tries to claim session s1.
    // Daemon must drop the link silently; subsequent session:jump should
    // still see no holder.
    await postHook("SessionStart", { session_id: "s1", cwd: "/proj-a" });
    const plugin = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      plugin.addEventListener("open", () => resolve(), { once: true });
      plugin.addEventListener("error", reject, { once: true });
    });
    plugin.send(JSON.stringify({ type: "pty-holder:link-session", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(focusCalls).toEqual([undefined]);
    plugin.close();
  });

  test("when holder disconnects, its session linkages are cleared", async () => {
    await postHook("SessionStart", { session_id: "s1", cwd: "/proj-a" });
    const holder = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      holder.addEventListener("open", () => resolve(), { once: true });
      holder.addEventListener("error", reject, { once: true });
    });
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
    // Wait for close handler to run.
    await new Promise((r) => setTimeout(r, 50));

    const plugin = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      plugin.addEventListener("open", () => resolve(), { once: true });
      plugin.addEventListener("error", reject, { once: true });
    });
    plugin.send(JSON.stringify({ type: "session:jump", sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 50));

    expect(focusCalls).toEqual([undefined]);
    plugin.close();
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
