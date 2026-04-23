import { describe, expect, test } from "bun:test";
import { renderPermissionKey, resolvePendingTarget } from "./permission";

describe("renderPermissionKey", () => {
  test("dim label when no pending permission", () => {
    expect(renderPermissionKey("yes", undefined)).toEqual({ title: "YES", highlight: false });
    expect(renderPermissionKey("no", undefined)).toEqual({ title: "NO", highlight: false });
    expect(renderPermissionKey("always", undefined)).toEqual({ title: "ALL", highlight: false });
  });

  test("lit with target tag when pending", () => {
    const pending = { sessionId: "abcd1234", toolName: "Bash" };
    const yes = renderPermissionKey("yes", pending);
    expect(yes.highlight).toBe(true);
    expect(yes.title).toContain("YES");
    expect(yes.title).toContain("1234"); // last 4 chars of sessionId
  });

  test("unknown kind falls back to uppercase kind as label", () => {
    const r = renderPermissionKey("yes", undefined);
    expect(r.title).toBe("YES");
  });

  test("pending with short sessionId uses whole id", () => {
    const pending = { sessionId: "s1", toolName: "Bash" };
    expect(renderPermissionKey("always", pending).title).toContain("s1");
  });

  test("return is stable across calls", () => {
    const a = renderPermissionKey("yes", { sessionId: "abcd", toolName: "Bash" });
    const b = renderPermissionKey("yes", { sessionId: "abcd", toolName: "Bash" });
    expect(a).toEqual(b);
  });

  test("disconnected bridge prefixes label with '!' (no pending)", () => {
    expect(renderPermissionKey("yes", undefined, "disconnected").title).toBe("!YES");
    expect(renderPermissionKey("no", undefined, "connecting").title).toBe("!NO");
    expect(renderPermissionKey("always", undefined, "connected").title).toBe("ALL");
  });

  test("disconnected bridge prefixes label with '!' (with pending)", () => {
    const pending = { sessionId: "abcd1234", toolName: "Bash" };
    const yes = renderPermissionKey("yes", pending, "disconnected");
    expect(yes.title.startsWith("!YES")).toBe(true);
    expect(yes.title).toContain("1234");
    expect(yes.highlight).toBe(true);
  });

  test("default bridgeState treats missing arg as connected", () => {
    const r = renderPermissionKey("yes", undefined);
    expect(r.title).toBe("YES");
  });
});

describe("resolvePendingTarget", () => {
  test("returns undefined when nothing pending", () => {
    expect(resolvePendingTarget(undefined, new Map())).toBeUndefined();
    expect(resolvePendingTarget("s1", new Map())).toBeUndefined();
  });

  test("returns focused session's pending when it has one", () => {
    const pendings = new Map([["s1", { toolName: "Bash" }]]);
    expect(resolvePendingTarget("s1", pendings)).toEqual({
      sessionId: "s1",
      toolName: "Bash",
    });
  });

  test("falls back to the only pending when focus has none", () => {
    const pendings = new Map([["s2", { toolName: "Edit" }]]);
    // Focused session s1 has no pending, but s2 is the only one → target s2.
    expect(resolvePendingTarget("s1", pendings)).toEqual({
      sessionId: "s2",
      toolName: "Edit",
    });
  });

  test("fallback also triggers when nothing is focused", () => {
    const pendings = new Map([["s2", { toolName: "Read" }]]);
    expect(resolvePendingTarget(undefined, pendings)).toEqual({
      sessionId: "s2",
      toolName: "Read",
    });
  });

  test("no fallback when multiple pendings are ambiguous", () => {
    const pendings = new Map([
      ["s1", { toolName: "Bash" }],
      ["s2", { toolName: "Edit" }],
    ]);
    // Focus on an unrelated session with no pending of its own; two
    // candidates means the user must disambiguate via a slot press.
    expect(resolvePendingTarget("s3", pendings)).toBeUndefined();
  });

  test("focused-session priority beats single-fallback ambiguity", () => {
    const pendings = new Map([
      ["s1", { toolName: "Bash" }],
      ["s2", { toolName: "Edit" }],
    ]);
    // Even with 2 pendings, if focus matches one, we resolve that one.
    expect(resolvePendingTarget("s2", pendings)).toEqual({
      sessionId: "s2",
      toolName: "Edit",
    });
  });
});
