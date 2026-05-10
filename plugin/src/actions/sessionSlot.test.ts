import { describe, expect, test } from "bun:test";
import type { SessionSnapshot, SessionState } from "../../../daemon/src/types";
import {
  EMPTY_SLOT_BG,
  STATE_COLOURS,
  renderSessionSlot,
  renderSessionSlotImage,
} from "./sessionSlot";

const makeSnap = (overrides: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  sessionId: "s1",
  cwd: "/home/nick/project",
  state: "idle",
  startedAt: 100,
  lastActivityAt: 200,
  hasPendingPermission: false,
  linked: true,
  ...overrides,
});

describe("renderSessionSlot — empty slot", () => {
  test("no session renders empty/dim background with no title", () => {
    const r = renderSessionSlot(undefined, undefined);
    expect(r.title).toBe("");
    expect(r.backgroundHex).toBe(EMPTY_SLOT_BG);
    expect(r.dim).toBe(true);
    expect(r.pulse).toBe(false);
  });

  test("no session ignores focused id", () => {
    const r = renderSessionSlot(undefined, "s1");
    expect(r.title).toBe("");
    expect(r.dim).toBe(true);
  });
});

describe("renderSessionSlot — state → colour mapping", () => {
  const cases: Array<[SessionState, string, boolean]> = [
    ["idle", STATE_COLOURS.idle, false],
    ["thinking", STATE_COLOURS.thinking, false],
    ["tool", STATE_COLOURS.tool, false],
    ["permission-pending", STATE_COLOURS["permission-pending"], true],
    ["done", STATE_COLOURS.done, false],
    ["error", STATE_COLOURS.error, false],
  ];

  for (const [state, expectedHex, expectedPulse] of cases) {
    test(`state=${state} → bg ${expectedHex}, pulse=${expectedPulse}`, () => {
      const r = renderSessionSlot(makeSnap({ state }), undefined);
      expect(r.backgroundHex).toBe(expectedHex);
      expect(r.pulse).toBe(expectedPulse);
      expect(r.dim).toBe(false);
    });
  }

  test("state palette uses lowercase hex for consistency", () => {
    for (const hex of Object.values(STATE_COLOURS)) {
      expect(hex).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(EMPTY_SLOT_BG).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe("renderSessionSlotImage — SVG data URL", () => {
  test("returns an SVG data URL (url-encoded)", () => {
    const url = renderSessionSlotImage({ backgroundHex: "#2f855a", dim: false });
    expect(url.startsWith("data:image/svg+xml;utf8,")).toBe(true);
    const decoded = decodeURIComponent(url.slice("data:image/svg+xml;utf8,".length));
    expect(decoded).toContain('viewBox="0 0 72 72"');
    expect(decoded).toContain('fill="#2f855a"');
  });

  test("dim (empty slot) overlays the >_ prompt glyph", () => {
    const url = renderSessionSlotImage({ backgroundHex: EMPTY_SLOT_BG, dim: true });
    const decoded = decodeURIComponent(url.slice("data:image/svg+xml;utf8,".length));
    expect(decoded).toContain("&gt;_");
  });

  test("non-dim (active session) shows only the color swatch, no glyph", () => {
    const url = renderSessionSlotImage({ backgroundHex: STATE_COLOURS.tool, dim: false });
    const decoded = decodeURIComponent(url.slice("data:image/svg+xml;utf8,".length));
    expect(decoded).not.toContain("&gt;_");
  });
});

describe("renderSessionSlot — title formatting", () => {
  test("title is basename of cwd", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/home/nick/project" }), undefined);
    expect(r.displayName).toBe("project");
  });

  test("title handles trailing slashes", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/home/nick/project/" }), undefined);
    expect(r.displayName).toBe("project");
  });

  test("displayName truncates to 10 chars", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/tmp/this-is-a-very-long-dirname" }), undefined);
    // basename = "this-is-a-very-long-dirname" → truncated to 10.
    expect(r.displayName).toBe("this-is-a-");
    expect(r.displayName?.length).toBe(10);
  });

  test("displayName prepends focus arrow when focused", () => {
    const r = renderSessionSlot(makeSnap({ sessionId: "s1", cwd: "/x/foo" }), "s1");
    expect(r.displayName).toBe("▸ foo");
  });

  test("displayName does NOT prepend focus arrow for non-focused session", () => {
    const r = renderSessionSlot(makeSnap({ sessionId: "s2", cwd: "/x/foo" }), "s1");
    expect(r.displayName).toBe("foo");
  });

  test("focus arrow is applied on top of truncation (truncates basename, then prefixes)", () => {
    const r = renderSessionSlot(makeSnap({ sessionId: "s1", cwd: "/tmp/alpha-beta-gamma" }), "s1");
    expect(r.displayName).toBe("▸ alpha-beta");
    // Basename "alpha-beta-gamma" truncated to 10 → "alpha-beta".
  });

  test("displayName handles single-segment cwd (no slashes)", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "root" }), undefined);
    expect(r.displayName).toBe("root");
  });

  test("displayName handles empty cwd", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "" }), undefined);
    expect(r.displayName).toBe("");
  });

  test("displayName handles root cwd", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/" }), undefined);
    expect(r.displayName).toBe("");
  });

  test("SDK title is always empty for active slots (we draw name in SVG ourselves)", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/x/foo" }), undefined);
    expect(r.title).toBe("");
  });
});

describe("renderSessionSlot — pureness", () => {
  test("returns stable output for the same input", () => {
    const snap = makeSnap({ state: "thinking" });
    expect(renderSessionSlot(snap, undefined)).toEqual(renderSessionSlot(snap, undefined));
  });

  test("does not mutate the input session", () => {
    const snap = makeSnap({ state: "tool" });
    const before = JSON.parse(JSON.stringify(snap));
    renderSessionSlot(snap, "other");
    expect(snap).toEqual(before);
  });
});

describe("renderSessionSlot — context-window indicator", () => {
  const ctx = (percentUsed: number) => ({
    used: 1,
    limit: 1_000_000,
    percentUsed,
    modelId: "claude-opus-4-7",
    fetchedAt: 0,
  });

  test("displayName present without context (full 10-char budget)", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/home/nick/myproj" }), undefined);
    expect(r.displayName).toBe("myproj");
    expect(r.title).toBe("");
    expect(r.contextFillPercent).toBeUndefined();
    expect(r.contextFillColor).toBeUndefined();
  });

  test("displayName + donut both rendered when context % present", () => {
    const r = renderSessionSlot(
      makeSnap({ cwd: "/home/nick/myproj", contextUsage: ctx(45) }),
      undefined,
    );
    expect(r.displayName).toBe("myproj");
    expect(r.title).toBe("");
    expect(r.contextFillPercent).toBe(45);
  });

  test("focused session keeps the ▸ marker on the name", () => {
    const r = renderSessionSlot(
      makeSnap({ cwd: "/home/nick/myproj", contextUsage: ctx(45) }),
      "s1",
    );
    expect(r.displayName).toBe("▸ myproj");
  });

  test("name budget tightens to 8 chars when context % present", () => {
    const r = renderSessionSlot(
      makeSnap({ cwd: "/home/nick/longname1", contextUsage: ctx(45) }),
      undefined,
    );
    expect(r.displayName).toBe("longname");
  });

  test("threshold colors: green <50%, yellow 50-79%, red >=80%", () => {
    expect(renderSessionSlot(makeSnap({ contextUsage: ctx(0) }), undefined).contextFillColor).toBe(
      "#94e2d5",
    );
    expect(renderSessionSlot(makeSnap({ contextUsage: ctx(49) }), undefined).contextFillColor).toBe(
      "#94e2d5",
    );
    expect(renderSessionSlot(makeSnap({ contextUsage: ctx(50) }), undefined).contextFillColor).toBe(
      "#f9e2af",
    );
    expect(renderSessionSlot(makeSnap({ contextUsage: ctx(79) }), undefined).contextFillColor).toBe(
      "#f9e2af",
    );
    expect(renderSessionSlot(makeSnap({ contextUsage: ctx(80) }), undefined).contextFillColor).toBe(
      "#f38ba8",
    );
    expect(
      renderSessionSlot(makeSnap({ contextUsage: ctx(100) }), undefined).contextFillColor,
    ).toBe("#f38ba8");
  });
});

describe("renderSessionSlotImage — context donut", () => {
  test("no donut when contextFillPercent undefined", () => {
    const url = renderSessionSlotImage({ backgroundHex: "#2b6cb0", dim: false });
    // No circle markup is added beyond the dim glyph (which only
    // appears when dim=true), so look for the donut's positioning
    // hint — the cx/cy at (36, 46).
    expect(url).not.toContain(encodeURIComponent('cy="44"'));
  });

  test("donut SVG includes the threshold color when percent present", () => {
    const url = renderSessionSlotImage({
      backgroundHex: "#2b6cb0",
      dim: false,
      contextFillPercent: 60,
      contextFillColor: "#f9e2af",
    });
    expect(url).toContain(encodeURIComponent("#f9e2af"));
    // Track + arc both centered at (36, 46) with r=18.
    expect(url).toContain(encodeURIComponent('cy="44"'));
    expect(url).toContain(encodeURIComponent('r="18"'));
    // % label sits at the donut's centre.
    expect(url).toContain(encodeURIComponent("60%"));
  });

  test("0% shows track only (no progress arc)", () => {
    const url = renderSessionSlotImage({
      backgroundHex: "#2b6cb0",
      dim: false,
      contextFillPercent: 0,
      contextFillColor: "#94e2d5",
    });
    // Track exists (opacity 0.35), but no green stroke-dashoffset arc.
    expect(url).toContain(encodeURIComponent('stroke-opacity="0.35"'));
    expect(url).not.toContain(encodeURIComponent("#94e2d5"));
    // Even at 0%, the centre label still says "0%" so the user sees
    // the donut hasn't been reached yet rather than a blank circle.
    expect(url).toContain(encodeURIComponent("0%"));
  });

  test("dim (empty slot) suppresses the donut even with a percent supplied", () => {
    const url = renderSessionSlotImage({
      backgroundHex: EMPTY_SLOT_BG,
      dim: true,
      contextFillPercent: 60,
      contextFillColor: "#f9e2af",
    });
    expect(url).not.toContain(encodeURIComponent("#f9e2af"));
    expect(url).not.toContain(encodeURIComponent('cy="44"'));
  });

  test("100% draws a full ring (dashoffset = 0)", () => {
    const url = renderSessionSlotImage({
      backgroundHex: "#742a2a",
      dim: false,
      contextFillPercent: 100,
      contextFillColor: "#f38ba8",
    });
    expect(url).toContain(encodeURIComponent('stroke-dashoffset="0.00"'));
    expect(url).toContain(encodeURIComponent("100%"));
  });
});
