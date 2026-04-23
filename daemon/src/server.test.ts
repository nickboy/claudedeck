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
