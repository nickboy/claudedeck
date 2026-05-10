/**
 * Generates a `.streamDeckProfile` file that pre-arranges all seven
 * ClaudeDeck actions on a 15-key MK.2 layout. Ships inside the plugin
 * bundle so users pick "ClaudeDeck" from the Stream Deck profile
 * dropdown (no drag-and-drop, no auto-switch — user chooses).
 *
 * Format derived from an on-disk Stream Deck.app v6 profile (Version
 * 3.0). Key quirks:
 *
 *   <outerUuid>.sdProfile/
 *     manifest.json                   ← Version: "3.0", AppIdentifier, Pages.*
 *     Profiles/
 *       <PAGE-UUID-UPPERCASE>/        ← same uuid as Pages.Current, case-flipped
 *         manifest.json               ← Controllers, Icon: "", Name: ""
 *
 * The OUTER uuid (wrapper dir name) and the PAGE uuid (inner dir +
 * Pages.*) are distinct. A minimal single-page profile still needs
 * both. Pages.* references the page uuid in lowercase; the
 * `Profiles/<id>/` directory is the same uuid uppercased.
 *
 * An older data-enabler/streamdeck-profile-generator (v2.0 format
 * with base32-hashed folder names) predates Stream Deck.app 6.x and
 * fails to import cleanly. We target the current on-disk shape.
 */

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface SlotSpec {
  col: number;
  row: number;
  uuid: string;
  name: string;
  /**
   * Stream Deck's built-in page-nav actions render their title from
   * the system (e.g. "1/3") when LinkedTitle is true. Our plugin
   * actions, on the other hand, want to be the sole title source —
   * see the LinkedTitle false comment in buildProfileManifests.
   */
  linkedTitle?: boolean;
}

// Stream Deck's built-in page navigation actions. Bottom-left and
// bottom-right of the MK.2 cycle through the profile's pages so the
// user can host additional content (other plugins, custom keys) on
// subsequent pages alongside ClaudeDeck's main layout.
//
// UUIDs verified against the user's own existing profile at
// ~/Library/Application Support/com.elgato.StreamDeck/ProfilesV2/.
const PAGE_PREVIOUS_UUID = "com.elgato.streamdeck.page.previous";
const PAGE_NEXT_UUID = "com.elgato.streamdeck.page.next";

export const DEFAULT_LAYOUT: readonly SlotSpec[] = [
  // Row 0 (5): session slots. Was rows 0+1 before the 5-session
  // overhaul; daemon's MAX_SESSIONS now matches.
  ...Array.from({ length: 5 }, (_, col) => ({
    col,
    row: 0,
    uuid: "com.nickboy.claudedeck.session-slot",
    name: "Session Slot",
  })),
  // Row 1 (5): permission keys + Wispr Flow + Plan Usage. Wispr
  // Flow now ships in the default layout (was dragged manually
  // before PR #48 graduated to a permanent feature).
  { col: 0, row: 1, uuid: "com.nickboy.claudedeck.permission.yes", name: "Permission — Yes" },
  { col: 1, row: 1, uuid: "com.nickboy.claudedeck.permission.no", name: "Permission — No" },
  { col: 2, row: 1, uuid: "com.nickboy.claudedeck.permission.always", name: "Permission — Always" },
  { col: 3, row: 1, uuid: "com.nickboy.claudedeck.wispr-flow", name: "Wispr Flow" },
  { col: 4, row: 1, uuid: "com.nickboy.claudedeck.plan-usage", name: "Plan Usage" },
  // Row 2 (3 used + 2 empty): page nav at the corners with Menu in
  // the middle. Cols 1 and 3 are intentionally omitted from the
  // Actions map — Stream Deck renders them as blank keys so the
  // user can drop their own actions there if they want.
  { col: 0, row: 2, uuid: PAGE_PREVIOUS_UUID, name: "Previous Page", linkedTitle: true },
  { col: 1, row: 2, uuid: "com.nickboy.claudedeck.arrow-up", name: "Arrow Up" },
  // ENTER replaces the original Menu key at center — Nick's only
  // use for Menu was toggling a diag view he never looked at, and
  // a physical ⏎ button at the center of the nav cluster makes the
  // Claude Code prompt-submit + option-pick workflow one-handed.
  { col: 2, row: 2, uuid: "com.nickboy.claudedeck.enter", name: "Enter" },
  { col: 3, row: 2, uuid: "com.nickboy.claudedeck.arrow-down", name: "Arrow Down" },
  { col: 4, row: 2, uuid: PAGE_NEXT_UUID, name: "Next Page", linkedTitle: true },
] as const;

export interface ActionEntry {
  ActionID: string;
  LinkedTitle: boolean;
  Name: string;
  Resources: null;
  Settings: Record<string, unknown>;
  State: number;
  States: Array<Record<string, unknown>>;
  UUID: string;
}

export interface ProfileManifest {
  Controllers: Array<{ Actions: Record<string, ActionEntry>; Type: "Keypad" }>;
  Icon: "";
  Name: "";
}

export interface TopManifest {
  AppIdentifier: "*";
  Device: { Model: string; UUID: string };
  Name: string;
  Pages: { Current: string; Default: string; Pages: string[] };
  Version: "3.0";
}

const NULL_UUID = "00000000-0000-0000-0000-000000000000";

// Stream Deck MK.2 device model code. Lifted from an on-disk
// Stream Deck.app profile attributed to a real MK.2 serial number
// (AL11K2C74300); Elgato doesn't publish a stable model-code table.
const MK2_MODEL = "20GAA9902";

export function buildProfileManifests(
  layout: readonly SlotSpec[],
  name: string,
  outerUuid: string,
  pageUuid: string,
): {
  topManifest: TopManifest;
  profileManifest: ProfileManifest;
  outerUuid: string;
  pageUuid: string;
} {
  const actions: Record<string, ActionEntry> = {};
  for (const slot of layout) {
    if (slot.col < 0 || slot.col > 4 || slot.row < 0 || slot.row > 2) {
      throw new Error(`invalid MK.2 coordinate: col=${slot.col} row=${slot.row}`);
    }
    actions[`${slot.col},${slot.row}`] = {
      ActionID: NULL_UUID,
      // LinkedTitle + hardcoded States[0].Title would lock the title to
      // the profile value and silently drop plugin.setTitle() calls on
      // some Stream Deck.app builds. Plugin actions stay false; page-
      // nav (system) actions opt in via slot.linkedTitle so their
      // system-rendered titles ("1/3") show up.
      LinkedTitle: slot.linkedTitle === true,
      Name: slot.name,
      Resources: null,
      Settings: {},
      State: 0,
      States: [{}],
      UUID: slot.uuid,
    };
  }
  return {
    topManifest: {
      AppIdentifier: "*",
      Device: { Model: MK2_MODEL, UUID: "" },
      Name: name,
      Pages: {
        Current: pageUuid,
        Default: pageUuid,
        Pages: [pageUuid],
      },
      Version: "3.0",
    },
    profileManifest: {
      Controllers: [{ Actions: actions, Type: "Keypad" }],
      Icon: "",
      Name: "",
    },
    outerUuid,
    pageUuid,
  };
}

/**
 * Deterministic UUIDs keep the shipped `.streamDeckProfile` byte-
 * identical across rebuilds so it can be committed without churn.
 * Two distinct uuids — one for the `.sdProfile/` wrapper, one for
 * the single page. Matches the shape SDA writes to disk.
 */
const DEFAULT_OUTER_UUID = "c1a5de5c-d6c9-4e40-aa5b-0123456789ab";
const DEFAULT_PAGE_UUID = "a2b3c4d5-e6f7-4890-abcd-ef0123456789";

export function writeProfileArchive(
  outputPath: string,
  layout: readonly SlotSpec[] = DEFAULT_LAYOUT,
  profileName = "ClaudeDeck",
  outerUuid: string = DEFAULT_OUTER_UUID,
  pageUuid: string = DEFAULT_PAGE_UUID,
): void {
  const { topManifest, profileManifest } = buildProfileManifests(
    layout,
    profileName,
    outerUuid,
    pageUuid,
  );
  const staging = mkdtempSync(join(tmpdir(), "claudedeck-profile-"));
  try {
    const sdProfileDir = `${outerUuid.toUpperCase()}.sdProfile`;
    const base = join(staging, sdProfileDir);
    const pageDirName = pageUuid.toUpperCase();
    mkdirSync(join(base, "Profiles", pageDirName), { recursive: true });
    writeFileSync(join(base, "manifest.json"), JSON.stringify(topManifest));
    writeFileSync(
      join(base, "Profiles", pageDirName, "manifest.json"),
      JSON.stringify(profileManifest),
    );
    mkdirSync(dirname(resolve(outputPath)), { recursive: true });
    try {
      rmSync(resolve(outputPath));
    } catch {
      // doesn't exist — fine
    }
    execSync(`cd "${staging}" && zip -qr "${resolve(outputPath)}" . -x ".*"`, {
      stdio: "inherit",
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const dir = dirname(resolve(import.meta.path ?? "."));
  const target = resolve(
    dir,
    "..",
    "com.nickboy.claudedeck.sdPlugin",
    "ClaudeDeck.streamDeckProfile",
  );
  writeProfileArchive(target);
  console.log(`wrote ${target}`);
}
