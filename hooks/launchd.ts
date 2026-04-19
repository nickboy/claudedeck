import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_LABEL = "com.nickboy.claudedeck";

export interface LaunchAgentOptions {
  label?: string;
  binaryPath: string;
  logPath: string;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&apos;")
    .replaceAll('"', "&quot;");
}

export function buildLaunchAgentPlist(opts: LaunchAgentOptions): string {
  const label = opts.label ?? DEFAULT_LABEL;
  const bin = escapeXml(opts.binaryPath);
  const log = escapeXml(opts.logPath);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${bin}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

export function writeLaunchAgentPlist(path: string, opts: LaunchAgentOptions): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, buildLaunchAgentPlist(opts));
}

/**
 * Determine whether a file at `path` is a LaunchAgent plist owned by
 * ClaudeDeck — matches either the supplied expected label or the default.
 * Used by `uninstall` so we never remove an unrelated agent.
 */
export function isLaunchAgentPlistOurs(
  path: string,
  expectedLabel: string = DEFAULT_LABEL,
): boolean {
  if (!existsSync(path)) return false;
  try {
    const content = readFileSync(path, "utf8");
    return content.includes(`<string>${expectedLabel}</string>`);
  } catch {
    return false;
  }
}
