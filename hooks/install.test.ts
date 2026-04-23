import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDEDECK_HOOK_TAG,
  buildClaudedeckHookEntry,
  installHooks,
  uninstallHooks,
} from "./install";

let dir: string;
let settingsPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-install-"));
  settingsPath = join(dir, "settings.local.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const readSettings = (): Record<string, unknown> =>
  JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;

type AnyHook = { type: string; url?: string; command?: string; timeout?: number };

describe("installHooks — fresh install", () => {
  test("creates settings file with hook entries when file is missing", () => {
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    expect(settings.hooks).toBeDefined();
    const hooks = settings.hooks as Record<string, unknown[]>;
    expect(Object.keys(hooks).sort()).toEqual(
      [
        "Notification",
        "PostToolUse",
        "PreToolUse",
        "SessionEnd",
        "SessionStart",
        "Stop",
        "UserPromptSubmit",
      ].sort(),
    );
  });

  test("emits type:http entries with the right URL per event", () => {
    const entry = buildClaudedeckHookEntry("SessionStart", 9127);
    expect(entry.type).toBe("http");
    expect(entry.url).toBe("http://127.0.0.1:9127/hooks/SessionStart");
    expect(entry.timeout).toBe(600);
  });

  test("URL target matches the event name for every canonical event", () => {
    const events = [
      "SessionStart",
      "SessionEnd",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "Notification",
    ] as const;
    for (const ev of events) {
      const entry = buildClaudedeckHookEntry(ev, 9127);
      expect(entry.url.endsWith(`/hooks/${ev}`)).toBe(true);
    }
  });

  test("each injected hook is recognisable so we can replace/uninstall later", () => {
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: AnyHook[] }>>;
    for (const event of Object.keys(hooks)) {
      const entries = hooks[event];
      expect(entries?.length).toBeGreaterThan(0);
      const ours = entries
        ?.flatMap((e) => e.hooks)
        .filter(
          (h) =>
            h.type === "http" &&
            h.url?.startsWith("http://127.0.0.1:") &&
            h.url?.endsWith(`/hooks/${event}`),
        );
      expect(ours?.length).toBe(1);
    }
  });
});

describe("installHooks — idempotent + preserves user hooks", () => {
  test("running install twice does not duplicate entries", () => {
    installHooks({ settingsPath, port: 9127 });
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: AnyHook[] }>>;
    for (const event of Object.keys(hooks)) {
      const ourEntries = hooks[event]
        ?.flatMap((e) => e.hooks)
        .filter(
          (h) =>
            h.type === "http" &&
            h.url?.startsWith("http://127.0.0.1:") &&
            h.url?.endsWith(`/hooks/${event}`),
        );
      expect(ourEntries?.length).toBe(1);
    }
  });

  test("installing with a new port updates the existing entry in place", () => {
    installHooks({ settingsPath, port: 9127 });
    installHooks({ settingsPath, port: 9200 });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: AnyHook[] }>>;
    const url = hooks.SessionStart?.[0]?.hooks?.[0]?.url ?? "";
    expect(url).toContain(":9200");
    expect(url).not.toContain(":9127");
  });

  test("preserves pre-existing user hooks in the same event", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              matcher: "",
              hooks: [{ type: "command", command: "echo 'user existing hook'" }],
            },
          ],
        },
      }),
    );
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: AnyHook[] }>>;
    const sessionStart = hooks.SessionStart ?? [];
    const allHooks = sessionStart.flatMap((e) => e.hooks);
    expect(allHooks.some((h) => h.command === "echo 'user existing hook'")).toBe(true);
    expect(
      allHooks.some(
        (h) =>
          h.type === "http" &&
          h.url?.startsWith("http://127.0.0.1:") &&
          h.url?.endsWith("/hooks/SessionStart"),
      ),
    ).toBe(true);
  });

  test("preserves non-hook sections of settings.local.json", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        permissions: { allow: ["Bash(ls:*)"] },
        customField: { keep: true },
      }),
    );
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    expect((settings.permissions as { allow: string[] }).allow).toEqual(["Bash(ls:*)"]);
    expect((settings.customField as { keep: boolean }).keep).toBe(true);
  });

  test("replaces a legacy type:command entry with the new type:http entry", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "",
              hooks: [
                {
                  type: "command",
                  command: `curl -sf http://127.0.0.1:9127/hooks/PreToolUse ${CLAUDEDECK_HOOK_TAG}`,
                },
              ],
            },
          ],
        },
      }),
    );
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: AnyHook[] }>>;
    const preTool = hooks.PreToolUse ?? [];
    const allHooks = preTool.flatMap((e) => e.hooks);
    // Legacy command entry replaced, new http entry present.
    expect(allHooks.some((h) => h.type === "command")).toBe(false);
    expect(allHooks.some((h) => h.type === "http")).toBe(true);
  });
});

describe("uninstallHooks", () => {
  test("removes our http entries, preserves user hooks", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "echo user" }] }],
        },
      }),
    );
    installHooks({ settingsPath, port: 9127 });
    uninstallHooks({ settingsPath });
    const settings = readSettings();
    const hooks = (settings.hooks ?? {}) as Record<string, Array<{ hooks: AnyHook[] }>>;
    const sessionStart = hooks.SessionStart ?? [];
    const allHooks = sessionStart.flatMap((e) => e.hooks);
    expect(allHooks).toHaveLength(1);
    expect(allHooks[0]?.command).toBe("echo user");
  });

  test("removes legacy command entries when uninstalling after a version bump", () => {
    // Pre-existing state from an older ClaudeDeck install (command type
    // with CLAUDEDECK_HOOK_TAG marker).
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "",
              hooks: [
                {
                  type: "command",
                  command: `curl -sf http://127.0.0.1:9127/hooks/PreToolUse ${CLAUDEDECK_HOOK_TAG}`,
                },
              ],
            },
          ],
        },
      }),
    );
    uninstallHooks({ settingsPath });
    const settings = readSettings();
    const hooks = (settings.hooks ?? {}) as Record<string, unknown[]>;
    expect(hooks.PreToolUse === undefined || (hooks.PreToolUse?.length ?? 0) === 0).toBe(true);
  });

  test("removes empty event arrays after uninstall", () => {
    installHooks({ settingsPath, port: 9127 });
    uninstallHooks({ settingsPath });
    const settings = readSettings();
    const hooks = (settings.hooks ?? {}) as Record<string, unknown[]>;
    for (const event of [
      "SessionStart",
      "SessionEnd",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "Notification",
    ]) {
      expect(hooks[event] === undefined || (hooks[event]?.length ?? 0) === 0).toBe(true);
    }
  });

  test("is a no-op on a file that never had our entries", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: { SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "x" }] }] },
      }),
    );
    uninstallHooks({ settingsPath });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: AnyHook[] }>>;
    expect(hooks.SessionStart?.[0]?.hooks?.[0]?.command).toBe("x");
  });

  test("is a no-op when settings file does not exist", () => {
    expect(() => uninstallHooks({ settingsPath })).not.toThrow();
  });
});
