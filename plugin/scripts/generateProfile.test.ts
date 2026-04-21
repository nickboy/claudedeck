import { describe, expect, test } from "bun:test";
import { DEFAULT_LAYOUT, buildProfileManifests } from "./generateProfile";

const FIXED_OUTER = "c1a5de5c-d6c9-4e40-aa5b-0123456789ab";
const FIXED_PAGE = "a2b3c4d5-e6f7-4890-abcd-ef0123456789";

describe("buildProfileManifests", () => {
  test("top-level manifest is Version 3.0 with AppIdentifier and Pages", () => {
    const { topManifest } = buildProfileManifests(
      DEFAULT_LAYOUT,
      "ClaudeDeck",
      FIXED_OUTER,
      FIXED_PAGE,
    );
    expect(topManifest.Name).toBe("ClaudeDeck");
    expect(topManifest.Version).toBe("3.0");
    expect(topManifest.AppIdentifier).toBe("*");
    expect(topManifest.Device.Model).toBe("20GAA9902");
    expect(topManifest.Device.UUID).toBe("");
  });

  test("Pages reference the page uuid (not the outer uuid)", () => {
    const { topManifest, pageUuid, outerUuid } = buildProfileManifests(
      DEFAULT_LAYOUT,
      "ClaudeDeck",
      FIXED_OUTER,
      FIXED_PAGE,
    );
    expect(outerUuid).toBe(FIXED_OUTER);
    expect(pageUuid).toBe(FIXED_PAGE);
    expect(topManifest.Pages.Current).toBe(FIXED_PAGE);
    expect(topManifest.Pages.Default).toBe(FIXED_PAGE);
    expect(topManifest.Pages.Pages).toEqual([FIXED_PAGE]);
    expect(topManifest.Pages.Current).not.toBe(outerUuid);
  });

  test("profile manifest carries Controllers + empty Icon/Name (matches on-disk shape)", () => {
    const { profileManifest } = buildProfileManifests(
      DEFAULT_LAYOUT,
      "ClaudeDeck",
      FIXED_OUTER,
      FIXED_PAGE,
    );
    expect(Object.keys(profileManifest).sort()).toEqual(["Controllers", "Icon", "Name"]);
    expect(profileManifest.Icon).toBe("");
    expect(profileManifest.Name).toBe("");
    const ctrl = profileManifest.Controllers[0];
    expect(ctrl?.Type).toBe("Keypad");
    expect(Object.keys(ctrl?.Actions ?? {}).length).toBe(15);
  });

  test("each slot in DEFAULT_LAYOUT lands at its declared coordinate", () => {
    const { profileManifest } = buildProfileManifests(
      DEFAULT_LAYOUT,
      "ClaudeDeck",
      FIXED_OUTER,
      FIXED_PAGE,
    );
    const actions = profileManifest.Controllers[0]?.Actions ?? {};
    expect(actions["0,0"]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
    expect(actions["4,1"]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
    expect(actions["0,2"]?.UUID).toBe("com.nickboy.claudedeck.permission.yes");
    expect(actions["1,2"]?.UUID).toBe("com.nickboy.claudedeck.permission.no");
    expect(actions["2,2"]?.UUID).toBe("com.nickboy.claudedeck.permission.always");
    expect(actions["3,2"]?.UUID).toBe("com.nickboy.claudedeck.plan-usage");
    expect(actions["4,2"]?.UUID).toBe("com.nickboy.claudedeck.menu");
  });

  test("row 0 and row 1 are all session slots (keys 1-10)", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_OUTER, FIXED_PAGE);
    const actions = profileManifest.Controllers[0]?.Actions ?? {};
    for (let col = 0; col < 5; col++) {
      for (let row = 0; row < 2; row++) {
        expect(actions[`${col},${row}`]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
      }
    }
  });

  test("action entries match on-disk shape (Resources null, LinkedTitle, States carry Title)", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_OUTER, FIXED_PAGE);
    const actions = profileManifest.Controllers[0]?.Actions ?? {};
    for (const entry of Object.values(actions)) {
      expect(entry.ActionID).toBe("00000000-0000-0000-0000-000000000000");
      expect(entry.LinkedTitle).toBe(true);
      expect(entry.Name).toBeTruthy();
      expect(entry.Resources).toBeNull();
      expect(entry.State).toBe(0);
      expect(entry.States.length).toBe(1);
      expect(entry.States[0]?.Title).toBeTruthy();
      expect(entry.UUID).toBeTruthy();
    }
  });

  test("deterministic output given seeded uuids (idempotent builds)", () => {
    const a = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_OUTER, FIXED_PAGE);
    const b = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_OUTER, FIXED_PAGE);
    expect(a).toEqual(b);
  });

  test("throws on a layout referencing an invalid coordinate", () => {
    expect(() =>
      buildProfileManifests(
        [{ col: 5, row: 0, uuid: "bad", name: "bad" }],
        "X",
        FIXED_OUTER,
        FIXED_PAGE,
      ),
    ).toThrow(/coordinate/);
  });
});
