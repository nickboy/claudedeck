/**
 * Generates a `.streamDeckProfile` file that pre-arranges all seven
 * ClaudeDeck actions on a 15-key MK.2 layout. Ships inside the plugin
 * bundle so users pick "ClaudeDeck" from the Stream Deck profile
 * dropdown (no drag-and-drop, no auto-switch — user chooses).
 *
 * Format reverse-engineered from data-enabler/streamdeck-profile-generator
 * (known-working against Stream Deck.app 6.x). Key quirks:
 *
 *   <profileUuid>.sdProfile/
 *     manifest.json               ← top-level, minimal
 *     Profiles/
 *       <folderId>/               ← base32-hash of uuid, NOT the uuid
 *         manifest.json           ← inner, just Controllers
 *
 * The folder name inside `Profiles/` is a base32-encoded 26-char hash
 * of the UUID (ending in `Z`). Elgato staff won't document this; the
 * hash is derived from exported profiles. See `profileFolderId()`.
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
  { col: 0, row: 2, uuid: "com.nickboy.claudedeck.permission.yes", name: "Permission — Yes" },
  { col: 1, row: 2, uuid: "com.nickboy.claudedeck.permission.no", name: "Permission — No" },
  { col: 2, row: 2, uuid: "com.nickboy.claudedeck.permission.always", name: "Permission — Always" },
  { col: 3, row: 2, uuid: "com.nickboy.claudedeck.plan-usage", name: "Plan Usage" },
  { col: 4, row: 2, uuid: "com.nickboy.claudedeck.menu", name: "Menu" },
] as const;

export interface ActionEntry {
  ActionID: string;
  LinkedTitle: boolean;
  Name: string;
  Settings: Record<string, unknown>;
  State: number;
  States: Array<Record<string, unknown>>;
  UUID: string;
}

export interface ProfileManifest {
  Controllers: Array<{ Actions: Record<string, ActionEntry>; Type: "Keypad" }>;
}

export interface TopManifest {
  Name: string;
  Pages: { Current: string; Pages: string[] };
  Version: "2.0";
}

const NULL_UUID = "00000000-0000-0000-0000-000000000000";

/**
 * Transforms a UUID into the 26-char base32 hash that Stream Deck
 * uses as the `Profiles/<id>/` folder name. Reverse-engineered from
 * exported profiles (see data-enabler/streamdeck-profile-generator).
 * Pure function — deterministic given the input UUID.
 */
export function profileFolderId(uuid: string): string {
  const hex = `${uuid.replace(/-/g, "")}000`;
  const groups = hex.match(/.{5}/g) ?? [];
  const base32 = groups
    .map((s) => Number.parseInt(s, 16).toString(32).padStart(4, "0"))
    .join("")
    .substring(0, 26)
    .toUpperCase()
    .replace(/V/g, "W")
    .replace(/U/g, "V");
  return `${base32}Z`;
}

export function buildProfileManifests(
  layout: readonly SlotSpec[],
  name: string,
  profileUuid: string,
): {
  topManifest: TopManifest;
  profileManifest: ProfileManifest;
  profileUuid: string;
  folderId: string;
} {
  const folderId = profileFolderId(profileUuid);
  const actions: Record<string, ActionEntry> = {};
  for (const slot of layout) {
    if (slot.col < 0 || slot.col > 4 || slot.row < 0 || slot.row > 2) {
      throw new Error(`invalid MK.2 coordinate: col=${slot.col} row=${slot.row}`);
    }
    actions[`${slot.col},${slot.row}`] = {
      ActionID: NULL_UUID,
      LinkedTitle: true,
      Name: slot.name,
      Settings: {},
      State: 0,
      States: [{ Title: slot.name }],
      UUID: slot.uuid,
    };
  }
  return {
    topManifest: {
      Name: name,
      Pages: { Current: folderId, Pages: [folderId] },
      Version: "2.0",
    },
    profileManifest: {
      Controllers: [{ Actions: actions, Type: "Keypad" }],
    },
    profileUuid,
    folderId,
  };
}

/**
 * Deterministic UUID keeps the shipped `.streamDeckProfile` byte-
 * identical across rebuilds so it can be committed without churn.
 */
const DEFAULT_PROFILE_UUID = "c1a5de5c-d6c9-4e40-aa5b-0123456789ab";

export function writeProfileArchive(
  outputPath: string,
  layout: readonly SlotSpec[] = DEFAULT_LAYOUT,
  profileName = "ClaudeDeck",
  profileUuid: string = DEFAULT_PROFILE_UUID,
): void {
  const { topManifest, profileManifest, folderId } = buildProfileManifests(
    layout,
    profileName,
    profileUuid,
  );
  const staging = mkdtempSync(join(tmpdir(), "claudedeck-profile-"));
  try {
    const sdProfileDir = `${profileUuid}.sdProfile`;
    const base = join(staging, sdProfileDir);
    mkdirSync(join(base, "Profiles", folderId), { recursive: true });
    writeFileSync(join(base, "manifest.json"), JSON.stringify(topManifest));
    writeFileSync(
      join(base, "Profiles", folderId, "manifest.json"),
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
