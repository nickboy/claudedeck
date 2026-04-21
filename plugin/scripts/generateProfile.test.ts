import { describe, expect, test } from "bun:test";
import { DEFAULT_LAYOUT, buildProfileManifests } from "./generateProfile";

describe("buildProfileManifests", () => {
  test("15-key MK.2 layout produces both top-level and profile manifests", () => {
    const { topManifest, profileManifest, profileId } = buildProfileManifests(
      DEFAULT_LAYOUT,
      "ClaudeDeck",
    );
    expect(typeof profileId).toBe("string");
    expect(profileId.length).toBeGreaterThan(10);

    expect(topManifest.Name).toBe("ClaudeDeck");
    expect(topManifest.Version).toBe("3.0");
    expect(topManifest.AppIdentifier).toBe("*");
    expect(topManifest.Device.Model).toBe("20GBA9901");
    expect(topManifest.Pages.Pages).toContain(profileId);
    expect(topManifest.Pages.Current).toBe(profileId);
    expect(topManifest.Pages.Default).toBe(profileId);

    const actions = profileManifest.Controllers[0]?.Actions;
    expect(actions).toBeDefined();
    expect(Object.keys(actions ?? {}).length).toBe(15);
  });

  test("each slot in DEFAULT_LAYOUT lands at its declared coordinate", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "ClaudeDeck");
    const actions = profileManifest.Controllers[0]?.Actions;
    expect(actions["0,0"]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
    expect(actions["4,1"]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
    expect(actions["0,2"]?.UUID).toBe("com.nickboy.claudedeck.permission.yes");
    expect(actions["1,2"]?.UUID).toBe("com.nickboy.claudedeck.permission.no");
    expect(actions["2,2"]?.UUID).toBe("com.nickboy.claudedeck.permission.always");
    expect(actions["3,2"]?.UUID).toBe("com.nickboy.claudedeck.plan-usage");
    expect(actions["4,2"]?.UUID).toBe("com.nickboy.claudedeck.menu");
  });

  test("row 0 and row 1 are all session slots (keys 1-10)", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X");
    const actions = profileManifest.Controllers[0]?.Actions;
    for (let col = 0; col < 5; col++) {
      for (let row = 0; row < 2; row++) {
        expect(actions[`${col},${row}`]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
      }
    }
  });

  test("each action entry has required fields", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X");
    const actions = profileManifest.Controllers[0]?.Actions;
    for (const [, entry] of Object.entries(actions)) {
      expect(entry.UUID).toBeTruthy();
      expect(entry.ActionID).toBeTruthy();
      expect(entry.Name).toBeTruthy();
      expect(Array.isArray(entry.States)).toBe(true);
    }
  });

  test("controller type is Keypad for MK.2", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X");
    expect(profileManifest.Controllers[0]?.Type).toBe("Keypad");
  });

  test("deterministic output given a seeded profileId (idempotent builds)", () => {
    const a = buildProfileManifests(DEFAULT_LAYOUT, "X", "fixed-id-xxx");
    const b = buildProfileManifests(DEFAULT_LAYOUT, "X", "fixed-id-xxx");
    expect(a).toEqual(b);
  });

  test("throws on a layout referencing an invalid coordinate", () => {
    expect(() =>
      buildProfileManifests([{ col: 5, row: 0, uuid: "bad", name: "bad" }], "X"),
    ).toThrow(/coordinate/);
  });
});
