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
    expect(r.title).toBe("project");
  });

  test("title handles trailing slashes", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/home/nick/project/" }), undefined);
    expect(r.title).toBe("project");
  });

  test("title truncates to 10 chars", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/tmp/this-is-a-very-long-dirname" }), undefined);
    // basename = "this-is-a-very-long-dirname" → truncated to 10.
    expect(r.title).toBe("this-is-a-");
    expect(r.title.length).toBe(10);
  });

  test("title prepends focus arrow when focused", () => {
    const r = renderSessionSlot(makeSnap({ sessionId: "s1", cwd: "/x/foo" }), "s1");
    expect(r.title).toBe("▸ foo");
  });

  test("title does NOT prepend focus arrow for non-focused session", () => {
    const r = renderSessionSlot(makeSnap({ sessionId: "s2", cwd: "/x/foo" }), "s1");
    expect(r.title).toBe("foo");
  });

  test("focus arrow is applied on top of truncation (truncates basename, then prefixes)", () => {
    const r = renderSessionSlot(makeSnap({ sessionId: "s1", cwd: "/tmp/alpha-beta-gamma" }), "s1");
    expect(r.title).toBe("▸ alpha-beta");
    // Basename "alpha-beta-gamma" truncated to 10 → "alpha-beta".
  });

  test("title handles single-segment cwd (no slashes)", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "root" }), undefined);
    expect(r.title).toBe("root");
  });

  test("title handles empty cwd", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "" }), undefined);
    expect(r.title).toBe("");
  });

  test("title handles root cwd", () => {
    const r = renderSessionSlot(makeSnap({ cwd: "/" }), undefined);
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
