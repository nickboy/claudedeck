import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCookieSet } from "./cookieSet";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudedeck-cookie-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const captureOutput = () => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    stdout: (s: string) => out.push(s),
    stderr: (s: string) => err.push(s),
    get out() {
      return out.join("");
    },
    get err() {
      return err.join("");
    },
  };
};

describe("runCookieSet", () => {
  test("prompts, reads one line, writes chmod 0600 cookie file", async () => {
    const io = captureOutput();
    const cookiePath = join(dir, ".claudedeck", "cookie");
    const code = await runCookieSet(
      {
        cookiePath,
        readLine: async () => "sessionKey=abc123\n",
      },
      io,
    );
    expect(code).toBe(0);
    expect(io.out).toContain("Paste your claude.ai sessionKey");
    expect(io.out).toContain("cookie saved");
    expect(existsSync(cookiePath)).toBe(true);
    const body = readFileSync(cookiePath, "utf8");
    expect(body).toBe("sessionKey=abc123");
    const mode = statSync(cookiePath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("creates parent directories if missing", async () => {
    const io = captureOutput();
    const cookiePath = join(dir, "nested", "deeper", "cookie");
    const code = await runCookieSet(
      {
        cookiePath,
        readLine: async () => "abc\n",
      },
      io,
    );
    expect(code).toBe(0);
    expect(existsSync(cookiePath)).toBe(true);
  });

  test("empty input exits 1 without writing anything", async () => {
    const io = captureOutput();
    const cookiePath = join(dir, "cookie");
    const code = await runCookieSet(
      {
        cookiePath,
        readLine: async () => "   \n",
      },
      io,
    );
    expect(code).toBe(1);
    expect(io.err).toContain("empty");
    expect(existsSync(cookiePath)).toBe(false);
  });

  test("idempotent — re-writing overrides previous value with correct perms", async () => {
    const io = captureOutput();
    const cookiePath = join(dir, "cookie");
    await runCookieSet({ cookiePath, readLine: async () => "first\n" }, io);
    await runCookieSet({ cookiePath, readLine: async () => "second\n" }, io);
    expect(readFileSync(cookiePath, "utf8")).toBe("second");
    const mode = statSync(cookiePath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("stdin read failure surfaces as stderr + exit 1", async () => {
    const io = captureOutput();
    const code = await runCookieSet(
      {
        cookiePath: join(dir, "cookie"),
        readLine: async () => {
          throw new Error("stdin gone");
        },
      },
      io,
    );
    expect(code).toBe(1);
    expect(io.err).toContain("stdin gone");
  });

  test("prints byte count matching the written cookie length", async () => {
    const io = captureOutput();
    const cookiePath = join(dir, "cookie");
    await runCookieSet({ cookiePath, readLine: async () => "hello\n" }, io);
    expect(io.out).toContain("(5 bytes)");
  });
});
