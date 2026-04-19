import { describe, expect, test } from "bun:test";
import { PtyRingBuffer } from "./ptyRingBuffer";

describe("PtyRingBuffer", () => {
  test("push stores ANSI-stripped text", () => {
    const rb = new PtyRingBuffer();
    rb.push("\x1b[32mhello\x1b[0m world");
    expect(rb.getTail()).toBe("hello world");
  });

  test("empty ANSI-only input is dropped", () => {
    const rb = new PtyRingBuffer();
    rb.push("\x1b[32m\x1b[0m");
    expect(rb.getSize()).toBe(0);
    expect(rb.getAll()).toHaveLength(0);
  });

  test("eviction keeps size under cap", () => {
    const rb = new PtyRingBuffer(10);
    rb.push("aaaaaaaa"); // 8 bytes
    rb.push("bbbbbbbb"); // 8 bytes — pushes over 10, oldest evicted
    expect(rb.getSize()).toBeLessThanOrEqual(10);
    // Latest chunk always retained even if it exceeds cap alone.
    expect(rb.getTail()).toContain("b");
  });

  test("getTail returns last N bytes with partial chunk suffix", () => {
    const rb = new PtyRingBuffer();
    rb.push("abcdefghij");
    rb.push("klmnop");
    expect(rb.getTail(5)).toBe("lmnop");
  });

  test("getAroundTimestamp filters by time window", () => {
    const rb = new PtyRingBuffer();
    const before = Date.now();
    rb.push("x");
    const midpoint = Date.now();
    const chunks = rb.getAroundTimestamp(midpoint, 1000);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]?.ts).toBeGreaterThanOrEqual(before);
  });

  test("clear empties the buffer", () => {
    const rb = new PtyRingBuffer();
    rb.push("stuff");
    rb.clear();
    expect(rb.getSize()).toBe(0);
    expect(rb.getTail()).toBe("");
  });

  test("getAll returns a defensive copy", () => {
    const rb = new PtyRingBuffer();
    rb.push("a");
    const all = rb.getAll();
    all.length = 0;
    expect(rb.getAll()).toHaveLength(1);
  });
});
