import { describe, expect, test } from "bun:test";
import { renderClaudeAppLauncher } from "./claudeAppLauncher";

describe("renderClaudeAppLauncher", () => {
  test("produces the expected static title", () => {
    expect(renderClaudeAppLauncher()).toEqual({ title: "Claude\napp" });
  });

  test("is referentially stable (cheap to call repeatedly)", () => {
    const a = renderClaudeAppLauncher();
    const b = renderClaudeAppLauncher();
    expect(a).toEqual(b);
  });
});
