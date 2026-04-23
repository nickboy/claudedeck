import type { CliIO } from "./claudedeck";

export interface TestPermissionOptions {
  targetPort: number;
  timeoutMs?: number;
}

/**
 * End-to-end permission flow test that doesn't need Claude Code.
 *
 * Fires a synthetic PreToolUse hook to the live daemon (same shape
 * Claude Code would send), then waits for the HTTP response body.
 * The daemon holds the response until someone presses a physical
 * Stream Deck permission key — so if the Stream Deck plugin is
 * connected and wired correctly, pressing YES/NO/ALWAYS returns the
 * decision back here immediately.
 *
 * Lets Nick validate the daemon ↔ plugin chain in isolation without
 * staring at two `tail -f`s and juggling real Claude sessions.
 */
export async function runTestPermission(opts: TestPermissionOptions, io: CliIO): Promise<number> {
  const port = opts.targetPort;
  const timeoutMs = opts.timeoutMs ?? 300_000;

  io.stdout(`\nclaudedeck test-permission — daemon @ :${port}\n\n`);

  // 1. Daemon reachable?
  let sessionsBefore = 0;
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    const body = (await health.json()) as { ok?: boolean; sessions?: number };
    if (!body.ok) throw new Error(`health not ok: ${JSON.stringify(body)}`);
    sessionsBefore = body.sessions ?? 0;
    io.stdout(`  ✓ daemon healthy (${sessionsBefore} active sessions)\n`);
  } catch (err) {
    io.stderr(`  ✗ daemon unreachable: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  // 2. Plugin connected? subs=0 means no plugin listening, which means
  //    the daemon will fire-and-forget PreToolUse without holding — the
  //    press won't register. Bail with a clear diagnostic.
  // We can't directly query subs, but we can infer: send a probe
  // permission and see if daemon holds the response for >500ms. No
  // subscribers → instant return. Subscribers → held at least briefly.
  // Actually easier: just warn the user upfront and let them check.

  const sid = `test-perm-${Date.now().toString(36)}`;
  const tool = "Bash";
  io.stdout("\n  Firing synthetic PreToolUse:\n");
  io.stdout(`    session_id = ${sid}\n`);
  io.stdout(`    tool_name  = ${tool}\n\n`);
  io.stdout("  👉 Now press  YES / NO / ALWAYS  on Stream Deck Row 2.\n");
  io.stdout(`     (Waiting up to ${Math.round(timeoutMs / 1000)}s; Ctrl-C to cancel.)\n\n`);

  const started = Date.now();
  let response: Response;
  try {
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), timeoutMs + 10_000);
    response = await fetch(`http://127.0.0.1:${port}/hooks/PreToolUse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sid,
        cwd: process.cwd(),
        tool_name: tool,
        tool_input: { command: "echo 'claudedeck test-permission probe'" },
      }),
      signal: controller.signal,
    });
    clearTimeout(abort);
  } catch (err) {
    io.stderr(`\n  ✗ request failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const elapsedMs = Date.now() - started;
  const body = (await response.json()) as {
    hookSpecificOutput?: {
      hookEventName?: string;
      permissionDecision?: "allow" | "deny" | "ask";
      permissionDecisionReason?: string;
    };
    received?: boolean;
  };

  // Clean up the synthetic session so repeated test-permission runs
  // don't leak "test-perm-..." rows in the daemon state, pushing real
  // sessions out of slots 0-9. Fire-and-forget.
  fetch(`http://127.0.0.1:${port}/hooks/SessionEnd`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sid }),
  }).catch(() => {
    // non-fatal — leaks one row if daemon is unreachable here
  });

  io.stdout(`  Response in ${elapsedMs}ms (HTTP ${response.status})\n\n`);

  const decision = body.hookSpecificOutput?.permissionDecision;
  if (decision) {
    io.stdout(`  ✓ decision = ${decision}\n`);
    io.stdout(`    reason    = ${body.hookSpecificOutput?.permissionDecisionReason ?? "(none)"}\n`);
    if (elapsedMs < 500) {
      io.stdout("\n  ⚠  Fast return: daemon likely returned without waiting for\n");
      io.stdout(`     a key press. Either plugin isn't connected (subs=0) or\n`);
      io.stdout("     something else finalised the hook immediately.\n");
    } else {
      io.stdout("\n  🎉 End-to-end chain works: daemon → plugin → key press → daemon → HTTP.\n");
      io.stdout(`     Your press took ${Math.round(elapsedMs / 100) / 10}s to propagate.\n`);
    }
    return 0;
  }

  // No hookSpecificOutput means the daemon timed out or returned empty.
  io.stdout("  ✗ no permissionDecision in response body:\n");
  io.stdout(`    ${JSON.stringify(body)}\n\n`);
  if (elapsedMs >= timeoutMs - 1000) {
    io.stdout(`  Hit the daemon timeout (${Math.round(timeoutMs / 1000)}s).\n`);
    io.stdout("  Either no plugin was listening (subs=0) or no key was pressed.\n");
    io.stdout(`  Check ~/.claudedeck/daemon.log and plugin.log for 'subs=' and 'keyDown'.\n`);
  } else {
    io.stdout(`  Daemon returned early without a decision. Plugin likely isn't\n`);
    io.stdout("  connected over WebSocket (sockets.size == 0), so PreToolUse\n");
    io.stdout("  returned immediately with {received:true} instead of holding.\n");
    io.stdout("  → restart the plugin:  ~/.bun/bin/streamdeck restart com.nickboy.claudedeck\n");
  }
  return 2;
}
