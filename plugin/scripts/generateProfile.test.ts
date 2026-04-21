import { describe, expect, test } from "bun:test";
import { DEFAULT_LAYOUT, buildProfileManifests, profileFolderId } from "./generateProfile";

const FIXED_UUID = "c1a5de5c-d6c9-4e40-aa5b-0123456789ab";

describe("profileFolderId", () => {
  // Hashes lifted from data-enabler/streamdeck-profile-generator's test
  // vectors — they were captured from Stream Deck.app's own exports, so
  // we're pinned to whatever undocumented transform Elgato uses.
  test.each([
    ["33860c96-e0d7-48dd-a8cc-471a027a4822", "6E30P5N0QT4DRA6C8SD04VI848Z"],
    ["e4f228ae-b631-4b80-a552-76f65595373e", "SJP2HBLM655O19AIERR5B59N7OZ"],
    ["0767bac7-4a41-40c3-bdf9-921c2f20ff97", "0TJRLHQA850C7FFPI8E2V87WISZ"],
    ["ff328353-96b5-42ac-b90c-8c63c2a397cb", "WSP86KSMML1APE8CHHHS58SNPCZ"],
    ["32270b97-45f4-4ba4-9e91-b67277d7ef22", "68JGN5Q5VH5Q97KHMPP7FLWF48Z"],
    ["d8efb2ec-7317-4fc0-9153-52ca5e22eede", "R3NR5R3J2T7S14AJAB55S8NEROZ"],
    ["8bd54075-e1e1-4cd4-98c0-75509b029b43", "HFAK0TF1S56D9660EL89M0KR8CZ"],
    ["5abecb50-4b82-4e9e-a087-1fc3bc990deb", "BAWCMK2BG979T8473W1RP68DTCZ"],
    ["74e4444c-9eae-4d7e-95df-f21b1e3ac26a", "EJI48J4VLP6NT5EWV8DHSEM2D8Z"],
  ])("hashes %s → %s", (uuid, expected) => {
    expect(profileFolderId(uuid)).toBe(expected);
  });

  test("output is 27 uppercase chars ending in Z", () => {
    const id = profileFolderId(FIXED_UUID);
    expect(id.length).toBe(27);
    expect(id).toMatch(/^[A-Z0-9]+Z$/);
  });
});

describe("buildProfileManifests", () => {
  test("top-level manifest references the folder id, not the uuid", () => {
    const { topManifest, folderId, profileUuid } = buildProfileManifests(
      DEFAULT_LAYOUT,
      "ClaudeDeck",
      FIXED_UUID,
    );
    expect(profileUuid).toBe(FIXED_UUID);
    expect(folderId).toBe(profileFolderId(FIXED_UUID));
    expect(topManifest.Name).toBe("ClaudeDeck");
    expect(topManifest.Version).toBe("2.0");
    expect(topManifest.Pages.Current).toBe(folderId);
    expect(topManifest.Pages.Pages).toEqual([folderId]);
  });

  test("top-level manifest has minimal shape (no AppIdentifier, no Device)", () => {
    const { topManifest } = buildProfileManifests(DEFAULT_LAYOUT, "ClaudeDeck", FIXED_UUID);
    expect(Object.keys(topManifest).sort()).toEqual(["Name", "Pages", "Version"]);
  });

  test("profile manifest carries only Controllers", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "ClaudeDeck", FIXED_UUID);
    expect(Object.keys(profileManifest)).toEqual(["Controllers"]);
    const ctrl = profileManifest.Controllers[0];
    expect(ctrl?.Type).toBe("Keypad");
    expect(Object.keys(ctrl?.Actions ?? {}).length).toBe(15);
  });

  test("each slot in DEFAULT_LAYOUT lands at its declared coordinate", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "ClaudeDeck", FIXED_UUID);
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
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_UUID);
    const actions = profileManifest.Controllers[0]?.Actions ?? {};
    for (let col = 0; col < 5; col++) {
      for (let row = 0; row < 2; row++) {
        expect(actions[`${col},${row}`]?.UUID).toBe("com.nickboy.claudedeck.session-slot");
      }
    }
  });

  test("action entries match reference shape (ActionID null-uuid, States carry Title)", () => {
    const { profileManifest } = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_UUID);
    const actions = profileManifest.Controllers[0]?.Actions ?? {};
    for (const entry of Object.values(actions)) {
      expect(entry.ActionID).toBe("00000000-0000-0000-0000-000000000000");
      expect(entry.LinkedTitle).toBe(true);
      expect(entry.Name).toBeTruthy();
      expect(entry.State).toBe(0);
      expect(entry.States.length).toBe(1);
      expect(entry.States[0]?.Title).toBeTruthy();
      expect(entry.UUID).toBeTruthy();
    }
  });

  test("deterministic output given a seeded uuid (idempotent builds)", () => {
    const a = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_UUID);
    const b = buildProfileManifests(DEFAULT_LAYOUT, "X", FIXED_UUID);
    expect(a).toEqual(b);
  });

  test("throws on a layout referencing an invalid coordinate", () => {
    expect(() =>
      buildProfileManifests([{ col: 5, row: 0, uuid: "bad", name: "bad" }], "X", FIXED_UUID),
    ).toThrow(/coordinate/);
  });
});
