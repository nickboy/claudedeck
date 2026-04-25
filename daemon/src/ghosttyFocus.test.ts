import { describe, expect, test } from "bun:test";
import { buildGhosttyAppleScript } from "./ghosttyFocus";

describe("buildGhosttyAppleScript", () => {
  test("with non-empty ancestor list, script encodes pid match + System Events click", () => {
    const script = buildGhosttyAppleScript([64738, 64737, 1312]);
    expect(script).toContain("activate");
    // AS list literal joined with comma+space
    expect(script).toContain("{64738, 64737, 1312}");
    // Tab walk + name capture
    expect(script).toContain("focused terminal");
    expect(script).toContain("name of t");
    // System Events click on Window menu
    expect(script).toContain("System Events");
    expect(script).toContain("Window");
    expect(script).toContain("click menu item");
  });

  test("with empty list falls back to bare activate", () => {
    const script = buildGhosttyAppleScript([]);
    expect(script).toContain("activate");
    expect(script).not.toContain("focused terminal");
    expect(script).not.toContain("System Events");
  });

  test("with undefined falls back to bare activate", () => {
    const script = buildGhosttyAppleScript(undefined);
    expect(script).toContain("activate");
    expect(script).not.toContain("focused terminal");
  });

  test("filters out non-positive entries (defensive)", () => {
    // 0 and -1 are guards against upstream resolver bugs that would
    // produce a useless `is in {0, -1}` comparison.
    const script = buildGhosttyAppleScript([0, -1]);
    expect(script).toContain("activate");
    expect(script).not.toContain("focused terminal");
  });

  test("filters partial garbage but keeps valid pids", () => {
    const script = buildGhosttyAppleScript([0, 64737, -5, 1312]);
    expect(script).toContain("{64737, 1312}");
  });

  test("two builds with same input are byte-identical", () => {
    const a = buildGhosttyAppleScript([1, 2, 3]);
    const b = buildGhosttyAppleScript([1, 2, 3]);
    expect(a).toBe(b);
  });
});
