import { describe, expect, test } from "bun:test";
import { runRoundtrip } from "./roundtrip";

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

describe("runRoundtrip", () => {
  test("PASS when synthetic hook produces a session:update WS event", async () => {
    const io = captureOutput();
    const code = await runRoundtrip({ timeoutMs: 5000 }, io);
    expect(code).toBe(0);
    expect(io.out).toContain("roundtrip: PASS");
  });

  test("FAIL with a descriptive message if WS never receives the event", async () => {
    const io = captureOutput();
    // Use an absurdly short timeout to force failure independently of
    // real I/O. We also set the target port to something we never bind.
    const code = await runRoundtrip({ timeoutMs: 1, targetPort: 2 }, io);
    expect(code).toBe(1);
    expect(io.err).toContain("roundtrip: FAIL");
  });
});
