import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CliIO } from "./claudedeck";

export type LineReader = () => Promise<string>;

export interface CookieSetOptions {
  cookiePath: string;
  /**
   * Injection: in production, reads one line from process.stdin. In tests,
   * return a fixed string.
   */
  readLine?: LineReader;
}

const defaultReadLine: LineReader = () =>
  new Promise((resolve, reject) => {
    let data = "";
    const onData = (chunk: Buffer | string): void => {
      data += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const nl = data.indexOf("\n");
      if (nl >= 0) {
        process.stdin.off("data", onData);
        process.stdin.off("error", onError);
        process.stdin.pause();
        resolve(data.slice(0, nl));
      }
    };
    const onError = (err: Error): void => {
      process.stdin.off("data", onData);
      process.stdin.off("error", onError);
      reject(err);
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });

/**
 * Prompt-and-write flow for `~/.claudedeck/cookie`. Injection seams:
 *   - `cookiePath`: where to write (tests pass a tmp path).
 *   - `readLine`: what to treat as one line of stdin (tests bypass stdin).
 */
export async function runCookieSet(opts: CookieSetOptions, io: CliIO): Promise<number> {
  io.stdout("Paste your claude.ai sessionKey value (DevTools → Application → Cookies):\n");
  const reader = opts.readLine ?? defaultReadLine;
  let raw: string;
  try {
    raw = await reader();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`failed to read stdin: ${msg}\n`);
    return 1;
  }
  const cookie = raw.trim();
  if (cookie.length === 0) {
    io.stderr("cookie value was empty; nothing written.\n");
    return 1;
  }
  mkdirSync(dirname(opts.cookiePath), { recursive: true });
  writeFileSync(opts.cookiePath, cookie);
  chmodSync(opts.cookiePath, 0o600);
  io.stdout(`cookie saved (${cookie.length} bytes). restart daemon to pick up.\n`);
  return 0;
}
