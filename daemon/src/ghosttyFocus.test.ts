import { describe, expect, test } from "bun:test";
import { buildGhosttyAppleScript } from "./ghosttyFocus";

describe("buildGhosttyAppleScript", () => {
  test("when shellPid is provided, script targets that pid", () => {
    const script = buildGhosttyAppleScript(1093);
    expect(script).toContain("activate");
    expect(script).toContain("1093");
    // The script must walk windows + tabs and select the matching one.
    expect(script).toContain("windows");
    expect(script).toContain("tabs of");
    expect(script).toContain("focused terminal");
  });

  test("when shellPid is undefined, script only activates Ghostty", () => {
    const script = buildGhosttyAppleScript(undefined);
    expect(script).toContain("activate");
    // No tab-selection logic when we have no pid to match against.
    expect(script).not.toContain("focused terminal");
  });

  test("activate-only script is short and stable", () => {
    const a = buildGhosttyAppleScript(undefined);
    const b = buildGhosttyAppleScript(undefined);
    expect(a).toBe(b);
    expect(a.length).toBeLessThan(120);
  });

  test("script does not crash on a non-positive shellPid (treats it as missing)", () => {
    // Defense in depth: if upstream resolver returns 0 or negative,
    // don't emit a script with a useless `is 0` comparison.
    const script = buildGhosttyAppleScript(0);
    expect(script).not.toContain("focused terminal");
  });
});
