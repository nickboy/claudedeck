/**
 * Generates a `.streamDeckProfile` file that pre-arranges all seven
 * ClaudeDeck actions on a 15-key MK.2 layout. No drag-and-drop needed
 * at install time — users pick the profile from the Stream Deck app's
 * profile dropdown (or the plugin can force-switch on first connect).
 *
 * File format reverse-engineered from Elgato's docs
 * (<https://docs.elgato.com/streamdeck/sdk/guides/profiles/>):
 *
 *   <name>.streamDeckProfile      ← zip archive
 *   ├── manifest.json              (top-level: Pages pointer + Version)
 *   └── Profiles/
 *       └── <profileId>/
 *           └── manifest.json      (Controllers[0].Actions keyed "col,row")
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
}

export const DEFAULT_LAYOUT: readonly SlotSpec[] = [
  // Row 0 + Row 1 — 10 session slots
  ...Array.from({ length: 5 }, (_, col) => ({
    col,
    row: 0,
    uuid: "com.nickboy.claudedeck.session-slot",
    name: "Session Slot",
  })),
  ...Array.from({ length: 5 }, (_, col) => ({
    col,
    row: 1,
    uuid: "com.nickboy.claudedeck.session-slot",
    name: "Session Slot",
  })),
  // Row 2 — control keys
  { col: 0, row: 2, uuid: "com.nickboy.claudedeck.permission.yes", name: "Permission — Yes" },
  { col: 1, row: 2, uuid: "com.nickboy.claudedeck.permission.no", name: "Permission — No" },
  { col: 2, row: 2, uuid: "com.nickboy.claudedeck.permission.always", name: "Permission — Always" },
  { col: 3, row: 2, uuid: "com.nickboy.claudedeck.plan-usage", name: "Plan Usage" },
  { col: 4, row: 2, uuid: "com.nickboy.claudedeck.menu", name: "Menu" },
] as const;

export interface ActionEntry {
  UUID: string;
  ActionID: string;
  Name: string;
  Settings: Record<string, unknown> | null;
  State: number;
  States: Array<Record<string, unknown>>;
  LinkedTitle: boolean;
}

export interface ProfileManifest {
  Controllers: Array<{ Actions: Record<string, ActionEntry>; Type: "Keypad" | "Encoder" }>;
}

export interface TopManifest {
  Name: string;
  Version: "2.0";
  Pages: { Current: string; Pages: string[] };
  DeviceModel: string;
  Readonly: boolean;
}

const NULL_UUID = "00000000-0000-0000-0000-000000000000";

function randomId(): string {
  // Low-fidelity UUID-ish generator — Stream Deck app is forgiving about
  // the exact hex; only requires 32-hex-with-dashes structure.
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  return `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
}

export function buildProfileManifests(
  layout: readonly SlotSpec[],
  name: string,
  profileId: string = randomId(),
): {
  topManifest: TopManifest;
  profileManifest: ProfileManifest;
  profileId: string;
} {
  const actions: Record<string, ActionEntry> = {};
  for (const slot of layout) {
    if (slot.col < 0 || slot.col > 4 || slot.row < 0 || slot.row > 2) {
      throw new Error(`invalid MK.2 coordinate: col=${slot.col} row=${slot.row}`);
    }
    actions[`${slot.col},${slot.row}`] = {
      UUID: slot.uuid,
      ActionID: NULL_UUID,
      Name: slot.name,
      Settings: null,
      State: 0,
      States: [{ Title: "" }],
      LinkedTitle: true,
    };
  }
  return {
    topManifest: {
      Name: name,
      Version: "2.0",
      Pages: { Current: profileId, Pages: [profileId] },
      DeviceModel: "20GBA9901", // MK.2 model number; Elgato app is lenient but this matches
      Readonly: false,
    },
    profileManifest: {
      Controllers: [{ Actions: actions, Type: "Keypad" }],
    },
    profileId,
  };
}

/**
 * Fixed profile-id ensures the rebuilt .streamDeckProfile is byte-
 * identical on every `make plugin-profile` run, so the file can be
 * safely committed without churn. Stream Deck app just needs a
 * syntactically-valid 32-hex UUID; the string itself is opaque.
 */
const DEFAULT_PROFILE_ID = "c1a5de5c-d6c9-4e40-aa5b-0123456789ab";

export function writeProfileArchive(
  outputPath: string,
  layout: readonly SlotSpec[] = DEFAULT_LAYOUT,
  profileName = "ClaudeDeck",
  profileId: string = DEFAULT_PROFILE_ID,
): void {
  const { topManifest, profileManifest } = buildProfileManifests(layout, profileName, profileId);
  const staging = mkdtempSync(join(tmpdir(), "claudedeck-profile-"));
  try {
    mkdirSync(join(staging, "Profiles", profileId), { recursive: true });
    writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(topManifest, null, 2)}\n`);
    writeFileSync(
      join(staging, "Profiles", profileId, "manifest.json"),
      `${JSON.stringify(profileManifest, null, 2)}\n`,
    );
    mkdirSync(dirname(resolve(outputPath)), { recursive: true });
    // Use the host `zip` CLI so we don't add a runtime dep. macOS +
    // most Linux ship it; CI (ubuntu-latest) has it built in.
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
    "DefaultLayout.streamDeckProfile",
  );
  writeProfileArchive(target);
  console.log(`wrote ${target}`);
}
