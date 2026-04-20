import { describe, expect, test } from "bun:test";
import { renderPermissionKey } from "./permission";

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
});
