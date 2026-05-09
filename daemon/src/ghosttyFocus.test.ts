import { describe, expect, test } from "bun:test";
import { type JumpTarget, buildAppleScript } from "./ghosttyFocus";

describe("buildAppleScript — ghostty-tab", () => {
  test("with ancestor pids encodes pid match + System Events click", () => {
    const script = buildAppleScript({
      kind: "ghostty-tab",
      ancestorPids: [64738, 64737, 1312],
    });
    expect(script).toContain("Ghostty");
    expect(script).toContain("activate");
    expect(script).toContain("{64738, 64737, 1312}");
    expect(script).toContain("focused terminal");
    expect(script).toContain("name of t");
    expect(script).toContain("System Events");
    expect(script).toContain("Window");
    expect(script).toContain("click menu item");
  });

  test("filters non-positive pids defensively", () => {
    const script = buildAppleScript({
      kind: "ghostty-tab",
      ancestorPids: [0, 64737, -5, 1312],
    });
    expect(script).toContain("{64737, 1312}");
  });

  test("empty list collapses to bare Ghostty activate (no menu click)", () => {
    const script = buildAppleScript({ kind: "ghostty-tab", ancestorPids: [] });
    expect(script).toBe('tell application "Ghostty" to activate');
  });

  test("identical inputs produce identical scripts", () => {
    const a = buildAppleScript({ kind: "ghostty-tab", ancestorPids: [1, 2, 3] });
    const b = buildAppleScript({ kind: "ghostty-tab", ancestorPids: [1, 2, 3] });
    expect(a).toBe(b);
  });
});

describe("buildAppleScript — ghostty-bare", () => {
  test("activates Ghostty with no menu click", () => {
    const script = buildAppleScript({ kind: "ghostty-bare" });
    expect(script).toBe('tell application "Ghostty" to activate');
  });
});

describe("buildAppleScript — claude-app", () => {
  test("activates Claude.app", () => {
    const script = buildAppleScript({ kind: "claude-app" });
    expect(script).toBe('tell application "Claude" to activate');
  });

  test("doesn't reference Ghostty at all", () => {
    const script = buildAppleScript({ kind: "claude-app" });
    expect(script).not.toContain("Ghostty");
    expect(script).not.toContain("System Events");
  });
});

describe("buildAppleScript — exhaustiveness", () => {
  test("every JumpTarget kind produces a non-empty AS string", () => {
    const targets: JumpTarget[] = [
      { kind: "ghostty-tab", ancestorPids: [123] },
      { kind: "ghostty-bare" },
      { kind: "claude-app" },
    ];
    for (const t of targets) {
      const s = buildAppleScript(t);
      expect(s.length).toBeGreaterThan(0);
      expect(s).toContain("tell application");
    }
  });
});
