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
    // Layout: 5 session slots (row 0) + 5 fn keys (row 1) + 3 row-2
    // keys (prev | menu | next) = 13. Cols 1 and 3 of row 2 are
    // intentionally unmapped (left blank for the user).
    expect(Object.keys(ctrl?.Actions ?? {}).length).toBe(13);
  });

  test("each slot in DEFAULT_LAYOUT lands at its declared coordinate", () => {
    const { profileManifest } = buildProfileManifests(
      DEFAULT_LAYOUT,
      "ClaudeDeck",
      FIXED_OUTER,
      FIXED_PAGE,
    );
    const actions = profileManifest.Controllers[0]?.Actions ?? {};
    // Row 0: 5 session slots.
    expect(actions["0,0"]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
    expect(actions["4,0"]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
    // Row 1: permissions + wispr + plan.
    expect(actions["0,1"]?.UUID).toBe("com.nickboy.claudedeck.permission.yes");
    expect(actions["1,1"]?.UUID).toBe("com.nickboy.claudedeck.permission.no");
    expect(actions["2,1"]?.UUID).toBe("com.nickboy.claudedeck.permission.always");
    expect(actions["3,1"]?.UUID).toBe("com.nickboy.claudedeck.wispr-flow");
    expect(actions["4,1"]?.UUID).toBe("com.nickboy.claudedeck.plan-usage");
    // Row 2: prev | _ | menu | _ | next (cols 1 & 3 unmapped).
    expect(actions["0,2"]?.UUID).toBe("com.elgato.streamdeck.page.previous");
    expect(actions["1,2"]).toBeUndefined();
    expect(actions["2,2"]?.UUID).toBe("com.nickboy.claudedeck.menu");
    expect(actions["3,2"]).toBeUndefined();
    expect(actions["4,2"]?.UUID).toBe("com.elgato.streamdeck.page.next");
  });

  test("row 0 is all session slots (5 of them)", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_OUTER, FIXED_PAGE);
    const actions = profileManifest.Controllers[0]?.Actions ?? {};
    for (let col = 0; col < 5; col++) {
      expect(actions[`${col},0`]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
    }
  });

  test("plugin action entries keep LinkedTitle false; page-nav opts in", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_OUTER, FIXED_PAGE);
    const actions = profileManifest.Controllers[0]?.Actions ?? {};
    for (const entry of Object.values(actions)) {
      expect(entry.ActionID).toBe("00000000-0000-0000-0000-000000000000");
      // Plugin actions own their title via setTitle/setImage; page-nav
      // (system) actions render their own title and need LinkedTitle.
      const isPageNav = entry.UUID.startsWith("com.elgato.streamdeck.page.");
      expect(entry.LinkedTitle).toBe(isPageNav);
      expect(entry.Name).toBeTruthy();
      expect(entry.Resources).toBeNull();
      expect(entry.State).toBe(0);
      expect(entry.States.length).toBe(1);
      expect(entry.States[0]?.Title).toBeUndefined();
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
