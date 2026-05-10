import { describe, expect, test } from "bun:test";
import { dispatchHook } from "./hookDispatch";
import { StateStore } from "./stateStore";

const makeStore = () => new StateStore({ now: () => Date.now() });

describe("dispatchHook", () => {
  test("SessionStart registers a session in idle state", () => {
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/tmp/a" }, store);
    const session = store.get("s1");
    expect(session?.state).toBe("idle");
    expect(session?.cwd).toBe("/tmp/a");
  });

  test("UserPromptSubmit transitions to thinking", () => {
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook("UserPromptSubmit", { session_id: "s1" }, store);
    expect(store.get("s1")?.state).toBe("thinking");
  });

  test("PreToolUse records tool + pendingPermission", () => {
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook(
      "PreToolUse",
      { session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } },
      store,
    );
    const session = store.get("s1");
    expect(session?.state).toBe("tool");
    expect(session?.pendingPermission?.toolName).toBe("Bash");
  });

  test("PostToolUse clears pendingPermission and returns to thinking", () => {
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook("PreToolUse", { session_id: "s1", tool_name: "Bash", tool_input: {} }, store);
    dispatchHook("PostToolUse", { session_id: "s1" }, store);
    const session = store.get("s1");
    expect(session?.state).toBe("thinking");
    expect(session?.pendingPermission).toBeUndefined();
  });

  test("Stop transitions to done", () => {
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook("Stop", { session_id: "s1" }, store);
    expect(store.get("s1")?.state).toBe("done");
  });

  test("SessionEnd marks the session done but keeps it in the store", () => {
    // Claude Code fires SessionEnd in scenarios that don't actually
    // terminate the session (idle, /clear, transient subcommands).
    // Removing the session caused slots to vanish on the Stream Deck
    // even though the user could still type into that claude — the
    // slot would only reappear on the next UserPromptSubmit. Marking
    // 'done' instead keeps the slot visible (dimmed) and lets a
    // subsequent hook flip it back to thinking/tool naturally.
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook("SessionEnd", { session_id: "s1" }, store);
    const session = store.get("s1");
    expect(session).toBeDefined();
    expect(session?.state).toBe("done");
    expect(session?.pendingPermission).toBeFalsy();
  });

  test("SessionEnd clears any pending permission so the slot doesn't stay red", () => {
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook(
      "PreToolUse",
      { session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } },
      store,
    );
    expect(store.get("s1")?.pendingPermission).toBeTruthy();
    dispatchHook("SessionEnd", { session_id: "s1" }, store);
    expect(store.get("s1")?.pendingPermission).toBeFalsy();
    expect(store.get("s1")?.state).toBe("done");
  });

  test("UserPromptSubmit after SessionEnd flips state back to thinking (session resurrected naturally)", () => {
    // When claude fires SessionEnd prematurely, the user often types
    // again — that's our cue the session is still alive. The state
    // transition handles it: SessionEnd → done, then UserPromptSubmit
    // → thinking. No special resurrection logic needed.
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook("SessionEnd", { session_id: "s1" }, store);
    expect(store.get("s1")?.state).toBe("done");
    dispatchHook("UserPromptSubmit", { session_id: "s1" }, store);
    expect(store.get("s1")?.state).toBe("thinking");
  });

  test("Notification bumps lastActivityAt without changing state", async () => {
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook("UserPromptSubmit", { session_id: "s1" }, store);
    const before = store.get("s1")?.lastActivityAt ?? 0;
    await new Promise((r) => setTimeout(r, 5));
    dispatchHook("Notification", { session_id: "s1" }, store);
    const after = store.get("s1");
    expect(after?.state).toBe("thinking");
    expect(after?.lastActivityAt).toBeGreaterThan(before);
  });

  test("unknown event is a no-op", () => {
    const store = makeStore();
    dispatchHook("SessionStart", { session_id: "s1", cwd: "/a" }, store);
    dispatchHook("ImaginaryEvent", { session_id: "s1" }, store);
    expect(store.get("s1")?.state).toBe("idle");
  });

  test("auto-registers an unknown session on UserPromptSubmit and applies state", () => {
    const store = makeStore();
    dispatchHook("UserPromptSubmit", { session_id: "s-late", cwd: "/live" }, store);
    const session = store.get("s-late");
    expect(session?.state).toBe("thinking");
    expect(session?.cwd).toBe("/live");
  });

  test("auto-registers on PreToolUse too, with pendingPermission", () => {
    const store = makeStore();
    dispatchHook(
      "PreToolUse",
      { session_id: "s-late2", cwd: "/live", tool_name: "Bash", tool_input: { command: "ls" } },
      store,
    );
    const session = store.get("s-late2");
    expect(session?.state).toBe("tool");
    expect(session?.pendingPermission?.toolName).toBe("Bash");
  });

  test("SessionEnd for unknown session does NOT auto-register", () => {
    // We still want to skip auto-registration for SessionEnd; the
    // mark-done behaviour only applies to sessions we already know
    // about.
    const store = makeStore();
    dispatchHook("SessionEnd", { session_id: "never-seen" }, store);
    expect(store.list()).toHaveLength(0);
  });

  test("missing cwd in auto-register leaves cwd as empty string", () => {
    const store = makeStore();
    dispatchHook("UserPromptSubmit", { session_id: "s-no-cwd" }, store);
    expect(store.get("s-no-cwd")?.cwd).toBe("");
  });

  test("missing session_id is silently dropped", () => {
    const store = makeStore();
    expect(() => dispatchHook("SessionStart", { cwd: "/a" }, store)).not.toThrow();
    expect(store.list()).toHaveLength(0);
  });

  test("PreToolUse with a respond callback wires it into pendingPermission.respond", () => {
    const store = makeStore();
    const bodies: Array<Record<string, unknown>> = [];
    const respond = (body: Record<string, unknown>) => bodies.push(body);
    dispatchHook(
      "PreToolUse",
      { session_id: "s1", cwd: "/a", tool_name: "Bash", tool_input: { command: "ls" } },
      store,
      respond,
    );
    store.get("s1")?.pendingPermission?.respond("allow", "smoke");
    expect(bodies).toHaveLength(1);
    const body = bodies[0] as { hookSpecificOutput?: Record<string, unknown> };
    expect(body.hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "smoke",
    });
  });

  test("PreToolUse without respond uses a no-op stub (fire-and-forget legacy path)", () => {
    const store = makeStore();
    dispatchHook(
      "PreToolUse",
      { session_id: "s1", cwd: "/a", tool_name: "Bash", tool_input: {} },
      store,
    );
    expect(() => store.get("s1")?.pendingPermission?.respond("allow")).not.toThrow();
  });
});
