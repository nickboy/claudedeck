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

describe("installHooks — fresh install", () => {
  test("creates settings file with hook entries when file is missing", () => {
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    expect(settings.hooks).toBeDefined();
    const hooks = settings.hooks as Record<string, unknown[]>;
    // All 7 canonical events registered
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

  test("generated command contains curl, correct URL, and stdin piping", () => {
    const entry = buildClaudedeckHookEntry("SessionStart", 9127);
    expect(entry.command).toContain("curl");
    expect(entry.command).toContain("http://127.0.0.1:9127/hooks/SessionStart");
    expect(entry.command).toContain("-d @-");
  });

  test("hook command preserves stdout so PreToolUse responses reach Claude", () => {
    const entry = buildClaudedeckHookEntry("PreToolUse", 9127);
    // curl body must NOT be redirected — Claude reads stdout.
    // `2>/dev/null` (stderr) is fine; `>/dev/null` (stdout) is not.
    expect(entry.command).not.toContain(" >/dev/null");
    expect(entry.command).not.toContain(">/dev/null 2>&1");
    expect(entry.command).toContain("2>/dev/null");
    // Still safe on daemon-down: `|| true` keeps the hook exit code 0.
    expect(entry.command).toContain("|| true");
  });

  test("each injected hook is tagged so we can recognise our entries later", () => {
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    for (const event of Object.keys(hooks)) {
      const entries = hooks[event];
      expect(entries?.length).toBeGreaterThan(0);
      const ours = entries
        ?.flatMap((e) => e.hooks)
        .filter((h) => h.command.includes(CLAUDEDECK_HOOK_TAG));
      expect(ours?.length).toBe(1);
    }
  });
});

describe("installHooks — idempotent + preserves user hooks", () => {
  test("running install twice does not duplicate entries", () => {
    installHooks({ settingsPath, port: 9127 });
    installHooks({ settingsPath, port: 9127 });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    for (const event of Object.keys(hooks)) {
      const ourEntries = hooks[event]
        ?.flatMap((e) => e.hooks)
        .filter((h) => h.command.includes(CLAUDEDECK_HOOK_TAG));
      expect(ourEntries?.length).toBe(1);
    }
  });

  test("installing with a new port updates the existing entry in place", () => {
    installHooks({ settingsPath, port: 9127 });
    installHooks({ settingsPath, port: 9200 });
    const settings = readSettings();
    const hooks = settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    const cmd = hooks.SessionStart?.[0]?.hooks?.[0]?.command ?? "";
    expect(cmd).toContain(":9200");
    expect(cmd).not.toContain(":9127");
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
    const hooks = settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    const sessionStart = hooks.SessionStart ?? [];
    const allCommands = sessionStart.flatMap((e) => e.hooks).map((h) => h.command);
    expect(allCommands).toContain("echo 'user existing hook'");
    expect(allCommands.some((c) => c.includes(CLAUDEDECK_HOOK_TAG))).toBe(true);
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
});

describe("uninstallHooks", () => {
  test("removes only our entries, preserves user hooks", () => {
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
    const hooks = (settings.hooks ?? {}) as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    const sessionStart = hooks.SessionStart ?? [];
    const allCommands = sessionStart.flatMap((e) => e.hooks).map((h) => h.command);
    expect(allCommands).toEqual(["echo user"]);
  });

  test("removes empty event arrays after uninstall", () => {
    installHooks({ settingsPath, port: 9127 });
    uninstallHooks({ settingsPath });
    const settings = readSettings();
    const hooks = (settings.hooks ?? {}) as Record<string, unknown[]>;
    // All of our added events should be empty-or-gone since the user had none.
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
    const hooks = settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    expect(hooks.SessionStart?.[0]?.hooks?.[0]?.command).toBe("x");
  });

  test("is a no-op when settings file does not exist", () => {
    expect(() => uninstallHooks({ settingsPath })).not.toThrow();
  });
});
