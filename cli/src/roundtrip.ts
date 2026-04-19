import { bootstrap } from "../../daemon/src/bootstrap";
import type { CliIO } from "./claudedeck";

export interface RoundtripOptions {
  timeoutMs?: number;
  /**
   * If set, skips spinning up an in-process daemon and targets this port
   * instead (useful for hitting a production daemon). Default: spin one up.
   */
  targetPort?: number;
}

export async function runRoundtrip(opts: RoundtripOptions, io: CliIO): Promise<number> {
  const timeoutMs = opts.timeoutMs ?? 5000;

  let port: number;
  let shutdown: (() => Promise<void>) | undefined;

  if (opts.targetPort) {
    port = opts.targetPort;
  } else {
    const running = await bootstrap({ configPath: "/no/such/path", port: 0 });
    port = running.port;
    shutdown = running.shutdown;
  }

  try {
    const result = await doRoundtrip(port, timeoutMs);
    if (result.ok) {
      io.stdout(`roundtrip: PASS (event round-tripped in ${result.elapsedMs}ms)\n`);
      return 0;
    }
    io.stderr(`roundtrip: FAIL — ${result.reason}\n`);
    return 1;
  } finally {
    if (shutdown) await shutdown();
  }
}

interface DoRoundtripResult {
  ok: boolean;
  reason?: string;
  elapsedMs?: number;
}

async function doRoundtrip(port: number, timeoutMs: number): Promise<DoRoundtripResult> {
  const started = Date.now();
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const opened = new Promise<void>((resolve, reject) => {
      ws?.addEventListener("open", () => resolve(), { once: true });
      ws?.addEventListener(
        "error",
        (e: Event) =>
          reject(new Error(`ws error: ${(e as { message?: string }).message ?? "unknown"}`)),
        { once: true },
      );
    });
    const openTimeout = new Promise<void>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`ws never opened within ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    await Promise.race([opened, openTimeout]);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const eventReceived = new Promise<void>((resolve, reject) => {
      const handler = (evt: MessageEvent) => {
        try {
          const parsed = JSON.parse(String(evt.data)) as { type?: string };
          if (parsed.type === "session:update") {
            ws?.removeEventListener("message", handler);
            resolve();
          }
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };
      ws?.addEventListener("message", handler);
    });
    const evtTimeout = new Promise<void>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no session:update within ${timeoutMs}ms`)),
        timeoutMs,
      );
    });

    const syntheticPayload = {
      session_id: `roundtrip-${Date.now()}`,
      cwd: "/tmp/roundtrip",
    };
    await fetch(`http://127.0.0.1:${port}/hooks/SessionStart`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(syntheticPayload),
    });

    await Promise.race([eventReceived, evtTimeout]);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    return { ok: true, elapsedMs: Date.now() - started };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, reason };
  } finally {
    if (timer) clearTimeout(timer);
    try {
      ws?.close();
    } catch {
      // ignore
    }
  }
}
