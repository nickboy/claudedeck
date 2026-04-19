/*
 * Borrowed from puritysb/AgentDeck (bridge/src/pty-ringbuffer.ts)
 * MIT License — Copyright (c) 2025 SerendipityBound
 *
 * MIT License
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

import stripAnsi from "strip-ansi";

interface TimestampedChunk {
  ts: number;
  clean: string;
}

const DEFAULT_MAX_BYTES = 128 * 1024;

export class PtyRingBuffer {
  private chunks: TimestampedChunk[] = [];
  private totalBytes = 0;
  private maxBytes: number;

  constructor(maxBytes = DEFAULT_MAX_BYTES) {
    this.maxBytes = maxBytes;
  }

  push(rawData: string): void {
    const clean = stripAnsi(rawData);
    if (!clean) return;

    const entry: TimestampedChunk = { ts: Date.now(), clean };
    const chunkBytes = Buffer.byteLength(clean);

    this.chunks.push(entry);
    this.totalBytes += chunkBytes;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift();
      if (removed) this.totalBytes -= Buffer.byteLength(removed.clean);
    }
  }

  getAroundTimestamp(ts: number, windowMs = 5000): TimestampedChunk[] {
    const from = ts - windowMs;
    const to = ts + windowMs;
    return this.chunks.filter((c) => c.ts >= from && c.ts <= to);
  }

  getTail(maxBytes = 32 * 1024): string {
    const parts: string[] = [];
    let remaining = maxBytes;

    for (let i = this.chunks.length - 1; i >= 0 && remaining > 0; i--) {
      const chunk = this.chunks[i];
      if (!chunk) continue;
      const bytes = Buffer.byteLength(chunk.clean);
      if (bytes <= remaining) {
        parts.unshift(chunk.clean);
        remaining -= bytes;
      } else {
        const suffix = chunk.clean.slice(-remaining);
        parts.unshift(suffix);
        remaining = 0;
      }
    }
    return parts.join("");
  }

  getAll(): TimestampedChunk[] {
    return [...this.chunks];
  }

  getSize(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }
}
