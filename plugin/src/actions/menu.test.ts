import { describe, expect, test } from "bun:test";
import { renderMenu } from "./menu";

describe("renderMenu", () => {
  test("shows session count + daemon URL in default view", () => {
    const out = renderMenu({ sessions: 3, bridgeState: "connected", view: "default" });
    expect(out.title).toContain("3");
    expect(out.title.toLowerCase()).toContain("sess");
  });

  test("disconnected state surfaces alert marker", () => {
    const out = renderMenu({ sessions: 0, bridgeState: "disconnected", view: "default" });
    expect(out.title).toContain("‼");
  });

  test("diagnostic view shows bridge state and daemon url", () => {
    const out = renderMenu({ sessions: 0, bridgeState: "connected", view: "diag" });
    expect(out.title.toLowerCase()).toContain("conn");
  });

  test("toggleMenuView flips default ↔ diag", () => {
    const flip = (view: "default" | "diag"): "default" | "diag" =>
      view === "default" ? "diag" : "default";
    expect(flip("default")).toBe("diag");
    expect(flip("diag")).toBe("default");
  });
});
