# Wispr Flow hotkey synthesis — research and resolution

**Date:** 2026-05-09
**Status:** Resolved — original synthesis approach is architecturally
infeasible, but Wispr Flow ships an undocumented URL scheme that
delivers the same outcome in one line.
**Author:** Research collated by Claude (3 parallel agents + local
binary inspection).

## TL;DR

| | |
|---|---|
| Problem | Daemon needs to trigger Wispr Flow's `Cmd+Opt+;` hands-free hotkey from a launchd-spawned, ad-hoc-signed `.app` bundle on macOS 26.5 Tahoe. |
| What was tried | `CGEventPost` 6-event sequence (Cmd↓ Opt↓ ;↓ ;↑ Opt↑ Cmd↑) with `kCGEventSourceStateHIDSystemState`, posted at `kCGHIDEventTap`. AppleScript `keystroke … using {cmd, opt}`. |
| Why it failed | Carbon `RegisterEventHotKey` is matched **inside WindowServer**, which gates synthesized events. No public flag combination on `CGEventRef` makes WindowServer treat a `CGEventPost`'d event as physical. This is **architectural**, not a bug, and not new in Tahoe. |
| What works | `open "wispr-flow://start-hands-free"` — Wispr Flow exposes an undocumented URL scheme registered as `wispr-flow` in its `Info.plist`. The deeplink handler invokes the same internal function as the hotkey path. |
| Side discoveries | `AXIsProcessTrustedWithOptions` returning `false` while `CGEventPost` works is **expected**: TCC has separate services `kTCCServiceAccessibility`, `kTCCServicePostEvent`, `kTCCServiceListenEvent`. Apple DTS recommends `CGPreflightPostEventAccess()` for the latter case. |

## Original problem statement

```
Setup:
- macOS 26.5 Tahoe (build 25F71), Apple Silicon, Darwin 25.5.0
- Daemon: Bun runtime, ad-hoc-signed .app bundle, user LaunchAgent
  - Bundle ID: com.nickboy.claudedeck.daemon
  - ppid=1 (launchd), uid=501 (user session)
  - Granted Accessibility for both .app bundle AND inner Mach-O
- Target: Wispr Flow (Carbon RegisterEventHotKey listener for hands-free)
- Goal: synthesize Cmd+Option+; from daemon → Wispr Flow listener fires

Works ✅:
- Physical keypress of Cmd+Opt+; → Wispr Flow opens
- bun:ffi CGEventPost of bare 'a' (no modifier) → appears in focused field

Does NOT work ❌:
1. AppleScript "keystroke ; using {cmd, opt}" — osascript OK, no reaction
2. CGEventPost with kCGEventSourceStateHIDSystemState (state=1):
   - 6-event modifier sequence with accumulated flags per event
   - 30 ms delays between events
   - Verified eventStateId=1, flags include cmd|alt
   - Wispr Flow still doesn't fire

Anomaly:
AXIsProcessTrustedWithOptions(NULL) returns false from the daemon, yet
bare-key CGEventPost still delivers — suggests TCC has multiple buckets
or the AX-trust API runs against different attribution than CGEventPost.
```

## Resolution: undocumented URL scheme

### Discovery

`/Applications/Wispr\ Flow.app/Contents/Info.plist` declares:

```xml
CFBundleURLTypes = Array {
    Dict {
        CFBundleURLName = Wispr Flow
        CFBundleURLSchemes = Array { wispr-flow }
    }
}
```

`strings` on `Contents/Resources/app.asar` (Wispr Flow is an Electron
app) reveals the full handler set:

```
wispr-flow://auth/transfer/success
wispr-flow://billing/cancel
wispr-flow://billing/success
wispr-flow://open
wispr-flow://start-hands-free   ← what we need
wispr-flow://stop-hands-free
wispr-flow://switch-mic?mic_name=...
```

### Handler internals (decompiled from app.asar)

The deeplink dispatcher (paraphrased):

```js
if (url.startsWith("wispr-flow://billing/success"))   { /* … */ }
else if (url.startsWith("wispr-flow://billing/cancel")){ /* … */ }
else if (url.startsWith("wispr-flow://open"))          { Q(url); }
else if (url.startsWith("wispr-flow://start-hands-free")) {
    if (status === Idle || status === Dismissed) {
        Qw(SB.Deeplink);   // SAME function as hotkey path
        sendEvent("DeeplinkStartHandsFree", { success: true });
    } else {
        sendEvent("DeeplinkStartHandsFree",
                  { success: false, reason: "not_idle" });
    }
}
else if (url.startsWith("wispr-flow://stop-hands-free")) {
    if (status === Listening && isLocked) {
        US(SB.Deeplink);   // SAME function as hotkey stop path
        sendEvent("DeeplinkStopHandsFree", { success: true });
    } else {
        sendEvent("DeeplinkStopHandsFree",
                  { success: false, reason: "not_in_hands_free_mode" });
    }
}
```

`SB.Deeplink` is just an enum tag for analytics — the actual state
machine call (`Qw` / `US`) is identical to the hotkey-press path. There
is no second-class citizen behavior.

### Implementation

A daemon written in Bun can fire the URL with no FFI at all:

```ts
import { spawn } from "node:child_process";

export function startHandsFree(): void {
  spawn("open", ["wispr-flow://start-hands-free"], {
    detached: true,
    stdio: "ignore",
  }).unref();
}

export function stopHandsFree(): void {
  spawn("open", ["wispr-flow://stop-hands-free"], {
    detached: true,
    stdio: "ignore",
  }).unref();
}
```

### Caveats verified in the handler

1. `start-hands-free` is **idempotent-when-active** — it logs and
   silently ignores the call if state is not `Idle` / `Dismissed`. So
   double-firing is safe.
2. `stop-hands-free` similarly only acts when `Listening && isLocked`.
3. Telemetry events are emitted (`DeeplinkStartHandsFree`,
   `DeeplinkStopHandsFree`) with success/reason — Wispr Flow knows the
   call originated from a deeplink. No deception, fully sanctioned
   path.
4. **Wispr Flow must be running** for the URL handler to dispatch. If
   it isn't, `open` will launch it and the URL will be passed to the
   freshly-launched process via `application(_:open:)` — works either
   way, just adds startup latency.
5. No special permissions needed beyond what the daemon already has
   for launching a child process. Specifically: **no Accessibility,
   no Automation, no Input Monitoring, no AppleEvent permission to
   Wispr Flow**. `open` runs in the daemon's session.

### Required: tell the user this is in use

The deeplink is undocumented today (2026-05). Wispr Flow could remove
it in a future release. Suggested mitigation:

- Add a `claudedeck doctor` check that fires
  `wispr-flow://start-hands-free` against a guard (e.g. with
  `--background`) and parses the `DeeplinkStartHandsFree` analytics
  result. Or just: if the URL stops working, surface a helpful error.
- File a GitHub issue / support email with Wispr Flow asking them to
  bless the deeplink as supported. Reference `app.asar`'s own
  `DeeplinkStartHandsFree` analytics event as evidence the handler is
  intentional, not vestigial.

## Why CGEventPost fundamentally cannot trigger Carbon hotkeys

This section captures the architectural research so future work doesn't
re-attempt the dead path.

### How `RegisterEventHotKey` actually receives events

`RegisterEventHotKey` is a thin Carbon shim over private SkyLight RPC:

```
RegisterEventHotKey(keyCode, modifiers, hotKeyId, …)
  → CGSSetHotKeyWithExclusion(connection, id, mask, keyCode, mods, …)
      // registers in WindowServer's per-key-combo table, keyed by
      // calling process's WindowServer connection
```

The matching path:

```
Real keyboard
  → IOHIDSystem driver
    → WindowServer input router
      → [hotkey matcher: matches against per-app registration table]
        → on hit: post NSSystemDefined event (subtype 6=down, 9=up)
                  with EventHotKeyID in data1
                  directly into REGISTERING APP's main event queue
                  (i.e. NOT the foreground app's queue)
        → on miss: dispatch normally to foreground app
```

Critical observation: **the match runs inside WindowServer**, before
the event would be dispatched to a foreground app. WindowServer can
distinguish `CGEventPost` events from real-HID-driver events. Public
references:

- Aditya Vaidyam, "Building a Better RegisterEventHotKey" (2018) —
  full reverse-engineering of the SkyLight call.
  https://aditya.vaidyam.me/2018/03/16/Building-Better-RegisterEventHotKey.html
- Jamf, "Synthetic Reality" (2024) — log strings from
  WindowServer reverse-engineering: *"Dropping mouse down event because
  sender's PID (899) isn't 0 or self (828)"* — WindowServer
  `CGXSenderCanSynthesizeEvents()` gate.
  https://www.jamf.com/blog/synthetic-reality/
- Tencent KeenLab, "WindowServer: The privilege chameleon on macOS Pt.1"
  — internal IPC structure of WindowServer.
  https://keenlab.tencent.com/en/2016/07/22/WindowServer-The-privilege-chameleon-on-macOS-Part-1/

### What `kCGEventSourceStateHIDSystemState` does (and doesn't)

State=1 only controls the **modifier-state table** the event source
uses for its own flag bookkeeping. It does **not** rewrite the event's
provenance for WindowServer's hotkey matcher. Specifically:

- ✓ Cmd↓ followed by `;` keyDown will correctly carry cmd flag
- ✓ Multiple posts share modifier state across calls
- ✗ The event still has `kCGEventSourceUnixProcessID` set to the
  poster's PID
- ✗ WindowServer's hotkey matcher rejects events whose source isn't
  the IOHIDSystem driver

There is no public field on `CGEventRef` (or `IOHIDEvent`) that flips
"I came from real hardware."

### The sequencing micro-question (don't bother optimizing)

Your 6-event sequence is **the canonical pattern** — skhd, Hammerspoon,
all major projects do it the same way:

```
CGEventCreate(source) → set keyCode=Cmd, type=flagsChanged → post
CGEventCreate(source) → set keyCode=Opt, type=flagsChanged, flags=cmd → post
CGEventCreate(source) → set keyCode=;,   type=keyDown,     flags=cmd|alt → post
CGEventCreate(source) → set keyCode=;,   type=keyUp,       flags=cmd|alt → post
CGEventCreate(source) → set keyCode=Opt, type=flagsChanged, flags=cmd → post
CGEventCreate(source) → set keyCode=Cmd, type=flagsChanged, flags=0 → post
```

Tweaking the 30 ms delay (try 50 ms), or setting
`kCGEventSourceUserData` consistently, won't fix it — the rejection is
not at the receiving app. Confirmed by:

- Hammerspoon issue #313 — `hs.eventtap.keyStroke` cannot trigger its
  own `hs.hotkey` listeners; maintainer asmagill: *"This is a
  limitation of the CarbonEvents currently being used by `hs.hotkey`."*
  https://github.com/Hammerspoon/hammerspoon/issues/313
- Hammerspoon Google Group thread on the same.
  https://groups.google.com/g/hammerspoon/c/yp4AvJr5v7Q

### What Karabiner-Elements does differently

Karabiner-Elements explicitly does not use `CGEventPost` for output:

> "Events sent via CGEventPost have several limitations… the behavior
>  of the fn key sent via CGEventPost differs from that of the physical
>  fn key."
> — Karabiner-Elements DEVELOPMENT.md
> https://github.com/pqrs-org/Karabiner-Elements/blob/main/DEVELOPMENT.md

Karabiner ships **`Karabiner-DriverKit-VirtualHIDDevice`**, a DriverKit
extension that registers as a real HID keyboard. Events posted via
this device enter the IOHIDSystem driver path and ARE seen by
WindowServer's hotkey matcher as physical. This is the only currently-
supported path in 2025-2026 to inject events that fool Carbon hotkey
listeners.

https://github.com/pqrs-org/Karabiner-DriverKit-VirtualHIDDevice

### Tahoe-specific check: nothing changed here

I checked WWDC 2025 sessions, macOS 26 release notes, Karabiner /
yabai / Hammerspoon Tahoe issues, eclecticlight.co, and Apple's
26.0/26.1/26.2/26.3 security KBs:

- No new `kTCCServiceAccessibility` sub-bucket.
- No new tightening of `RegisterEventHotKey` or WindowServer
  hotkey-matching.
- Tahoe-specific Karabiner pain (issues #4313, #4314) is about
  driver extensions and Input Monitoring listing, NOT about
  Accessibility-grant gating of `CGEventPost`.
- The Sequoia regression `FB15168205` (option-only / option+shift
  hotkeys not firing in sandboxed apps) is about **registering**, not
  posting, and only affects `Option` without other modifiers — it
  doesn't apply to `Cmd+Opt+;`.
  https://github.com/feedback-assistant/reports/issues/552

So the symptom you saw on Tahoe would also have appeared on Sonoma /
Sequoia / Ventura.

## The TCC anomaly explained

`AXIsProcessTrustedWithOptions(NULL) == false` while `CGEventPost`
works is **expected behavior**, not a bug. TCC stores three separate
services:

| API call | TCC service queried |
|---|---|
| `AXIsProcessTrustedWithOptions(opts)` | `kTCCServiceAccessibility` |
| `CGEventPost`, `CGEventPostToPSN`, `CGEventPostToPid` | `kTCCServicePostEvent` |
| `CGEventTapCreate`, `CGEventTapCreateForPSN` | `kTCCServiceListenEvent` |

System Settings → Privacy & Security → Accessibility toggles all three
together for keystroke-poster apps, but the APIs query independently.
Apple DTS engineer Quinn explicitly says (developer forums #744440):

> "If you're using just CGEventTap, there's `CGPreflightListenEventAccess`,
>  `CGRequestListenEventAccess`, `CGPreflightPostEventAccess`, and
>  `CGRequestPostEventAccess`. **You only need the Accessibility privilege
>  if you're doing other stuff with Accessibility APIs.**"
> https://developer.apple.com/forums/thread/744440

Recommended: replace `AXIsProcessTrustedWithOptions(NULL)` checks with
`CGPreflightPostEventAccess()` (for posting) and
`CGPreflightListenEventAccess()` (for taps). The AX call is only
relevant if the daemon also queries UI elements via `AXUIElement*`.

### Ad-hoc signing + TCC interaction (worth knowing)

TCC stores both bundle ID and a `csreq` blob. For ad-hoc signatures,
the `csreq` pins the binary's `cdhash`, which changes every rebuild.
TCC has a fallback path that matches by bundle ID + path when `csreq`
mismatches, but it can become inconsistent if the same bundle ID has
been seen with multiple signatures:

- Apple Developer Forums #730043 — "How to handle TCC permissions on
  macOS"
  https://developer.apple.com/forums/thread/730043
- Rainforest QA, "Deep dive into macOS TCC.db"
  https://www.rainforestqa.com/blog/macos-tcc-db-deep-dive
- Howard Oakley, "A brief history of code signing on Macs" (2025-04-26)
  https://eclecticlight.co/2025/04/26/a-brief-history-of-code-signing-on-macs/

Mitigation if TCC behavior gets weird:

```
tccutil reset Accessibility com.nickboy.claudedeck.daemon
tccutil reset PostEvent     com.nickboy.claudedeck.daemon
tccutil reset ListenEvent   com.nickboy.claudedeck.daemon
```

Then re-grant via System Settings.

## Path comparison table

| Path | Description | Works? | Effort | Notes |
|---|---|---|---|---|
| **wispr-flow:// URL scheme** | `open "wispr-flow://start-hands-free"` | ✅ | 5 min | Discovered in this research. Undocumented but identical to hotkey path internally. |
| Pure `CGEventPost` | Synthesize Cmd+Opt+; via 6-event sequence | ❌ | — | Architectural rejection by WindowServer. Not fixable. |
| AppleScript `tell System Events to keystroke` | `osascript -e 'tell app …'` | ❌ | — | Same WindowServer path as `CGEventPost`, same rejection. |
| `IOHIDPostEvent` | Deprecated since 10.10 | ❌ | — | Still links but `IOHIDSystem` rejects unprivileged userspace clients on modern macOS. |
| `CGSPostKeyboardEvent` (private) | Per-WindowServer-connection inject | ❌ | — | Targets a specific app's queue, doesn't trip the hotkey table (matched before per-app dispatch). |
| Karabiner-DriverKit-VirtualHIDDevice (third-party) | Send events through Karabiner's `vhidd_server` Unix socket | ✅ | days | Requires user has Karabiner installed; daemon needs root (LaunchDaemon, not LaunchAgent). |
| Own DriverKit virtual HID extension | Ship our own DriverKit dext | ✅ | weeks | Requires paid Apple Developer ID + Apple-approved entitlement. Off the table for ad-hoc. |
| Apple Dictation API (`com.apple.speech.recognition`) | Native macOS dictation | N/A | — | Different system from Wispr Flow; doesn't help. |

## Sources cited

### Primary references on hotkey internals
- [Aditya Vaidyam — Building a Better RegisterEventHotKey](https://aditya.vaidyam.me/2018/03/16/Building-Better-RegisterEventHotKey.html)
- [avaidyam/CGSKeyboardShortcut.swift — the SkyLight RPC wrapper](https://github.com/avaidyam/CGSKeyboardShortcut/blob/master/CGSKeyboardShortcut.swift)
- [Jamf — Synthetic Reality](https://www.jamf.com/blog/synthetic-reality/)
- [Tencent KeenLab — WindowServer: The privilege chameleon on macOS Pt.1](https://keenlab.tencent.com/en/2016/07/22/WindowServer-The-privilege-chameleon-on-macOS-Part-1/)

### Empirical evidence from other projects
- [Hammerspoon issue #313: hs.hotkey upgrade to eventtap?](https://github.com/Hammerspoon/hammerspoon/issues/313)
- [Hammerspoon Google Group: hs.eventtap.keyStroke and bound hotkeys](https://groups.google.com/g/hammerspoon/c/yp4AvJr5v7Q)
- [skhd source — synthesize.c, same 6-event pattern](https://github.com/koekeishiya/skhd)
- [AeroSpace #1012 — CGEvent.tapCreate vs Carbon hotkeys, 2024 Apple DTS reply](https://github.com/nikitabobko/AeroSpace/issues/1012)

### Karabiner architecture
- [Karabiner-Elements DEVELOPMENT.md — explicit "no CGEventPost" rationale](https://github.com/pqrs-org/Karabiner-Elements/blob/main/DEVELOPMENT.md)
- [Karabiner-DriverKit-VirtualHIDDevice — the bypass mechanism](https://github.com/pqrs-org/Karabiner-DriverKit-VirtualHIDDevice)

### TCC bucket separation
- [Apple Developer Forums #744440 — Quinn on CGEventTap vs AXIsProcessTrust](https://developer.apple.com/forums/thread/744440)
- [Apple Developer Forums #727984 — AXIsProcessTrusted toggle race](https://developer.apple.com/forums/thread/727984)
- [Apple Developer Forums #730043 — How to handle TCC permissions](https://developer.apple.com/forums/thread/730043)
- [Apple Developer Forums #794253 — AXIsProcessTrusted returns true, but…](https://developer.apple.com/forums/thread/794253)
- [Apple — CGRequestPostEventAccess docs](https://developer.apple.com/documentation/coregraphics/cgrequestposteventaccess())
- [Apple — CGPreflightListenEventAccess docs](https://developer.apple.com/documentation/coregraphics/cgpreflightlisteneventaccess())
- [AtlasGondal/macos-pentesting-resources — kTCCService string list](https://github.com/AtlasGondal/macos-pentesting-resources/blob/main/tccd/kTCCService.md)
- [Rainforest QA — Deep dive into macOS TCC.db](https://www.rainforestqa.com/blog/macos-tcc-db-deep-dive)
- [Eclectic Light — A brief history of code signing on Macs (2025)](https://eclecticlight.co/2025/04/26/a-brief-history-of-code-signing-on-macs/)

### Tahoe-specific
- [macOS Tahoe 26 security content](https://support.apple.com/en-us/125110)
- [SecureMac — macOS Tahoe 26 Security and Privacy Guide](https://www.securemac.com/news/macos-tahoe-26-security-and-privacy-guide)
- [Karabiner-Elements #4313 (Input Monitoring listing on Tahoe)](https://github.com/pqrs-org/Karabiner-Elements/issues/4313)
- [Karabiner-Elements #4314 (driver ext on Tahoe)](https://github.com/pqrs-org/Karabiner-Elements/issues/4314)
- [yabai #2656 (Tahoe permission prompts)](https://github.com/koekeishiya/yabai/issues/2656)
- [feedback-assistant #552 — FB15168205 Sequoia option-hotkey regression](https://github.com/feedback-assistant/reports/issues/552)

### Wispr Flow
- [Wispr Flow — supported hotkeys](https://docs.wisprflow.ai/articles/2612050838-supported-unsupported-keyboard-hotkey-shortcuts)
- [Wispr Flow — hands-free mode](https://docs.wisprflow.ai/articles/6391241694-use-flow-hands-free)
- [Homebrew cask: wispr-flow](https://formulae.brew.sh/cask/wispr-flow)
- Local discovery: `Info.plist` URL scheme + `app.asar` deeplink
  handler — see "Resolution" section above. Verify on your install:
  ```
  /usr/libexec/PlistBuddy -c "Print :CFBundleURLTypes" \
    "/Applications/Wispr Flow.app/Contents/Info.plist"
  strings "/Applications/Wispr Flow.app/Contents/Resources/app.asar" \
    | grep -E "wispr-flow://[a-z/-]+" | sort -u
  ```

## Open verification step

This research did **not** execute `open "wispr-flow://start-hands-free"`
to confirm end-to-end behavior, because that would side-effect Wispr
Flow into hands-free mode (a user-visible action). Recommended first
step before integrating: run the command manually with Wispr Flow
running in idle state and confirm:

1. Hands-free indicator appears in the menu bar / Flow Bar.
2. Stop URL deactivates it: `open "wispr-flow://stop-hands-free"`.
3. Re-firing while already-active is a no-op (handler enforces idle
   precondition).

If any step fails, file with Wispr Flow support — the handler is
clearly intentional based on the analytics events emitted, so a
breakage would be a regression on their side.

## URL scheme activation issue (post-implementation discovery)

After integrating the URL-scheme path and shipping it to the user,
two follow-up issues surfaced. The first was fixed in the same patch
(`feat(wispr): push-to-talk UX`); the second remains a known caveat.

### Issue 1: `open` activates the URL handler app by default

**Symptom**: pressing the Stream Deck key brought Wispr Flow's window
to the foreground, stealing focus from Ghostty + Claude Code where
the user was typing.

**Root cause**: `/usr/bin/open` defaults to bringing the target app
to the foreground. Adding the `-g` ("background") flag tells
LaunchServices not to activate the app:

```bash
open -g wispr-flow://start-hands-free
```

`-g` is sufficient to keep LaunchServices from activating Wispr
Flow. **But** — see Issue 2 — Wispr Flow's own URL handler also
calls `hubWindow.focus()` from inside Electron, which can steal
focus regardless of how the URL was delivered.

### Issue 2: Wispr Flow's deeplink dispatcher calls `hubWindow.focus()` itself

**Discovered via decompilation of `Contents/Resources/app.asar`**.
Wispr Flow's URL dispatcher (paraphrased):

```js
// runs at Electron app.on('open-url', …) entry
hubWindow.focus();              // ← unconditional
const t = new URL(e);
const n = t.pathname.split(...);
// then dispatches to start-hands-free / stop-hands-free / open / …
```

Even with `open -g`, when the URL reaches Wispr Flow's Electron
process, the handler calls `hubWindow.focus()` before doing anything
else. If Wispr Flow's hub window happens to be visible (or
restorable), focus is stolen.

**Why physical hotkey doesn't have this problem**: a real keyboard
press goes through `IOHIDSystem → WindowServer →
RegisterEventHotKey`, which posts a `kEventHotKeyPressed` directly
into Wispr Flow's event queue and triggers the internal start
function. It bypasses the URL dispatcher entirely, so
`hubWindow.focus()` is never called.

The Electron community is aware — there's a long-standing feature
request for `dontAutoFocusAppOnOpenUrl` ([electron #42051](https://github.com/electron/electron/issues/42051),
opened May 2024, unresolved as of this writing).

### Mitigation pattern: focus-restore after URL fire

Standard pattern from Hammerspoon, Raycast, BetterTouchTool, and
Rectangle: after firing the URL, wait ~250-300 ms for the receiver
to finish its activation/focus dance, then yank focus back to the
intended target.

```ts
import { runJump } from "./ghosttyFocus";

const FOCUS_RESTORE_DELAY_MS = 300; // tune 200–400 ms

export function startDictation(ancestorPids: number[]): void {
  spawn("open", ["-g", "wispr-flow://start-hands-free"], {
    detached: true, stdio: "ignore",
  }).unref();
  // < 0 ms — Wispr Flow's hubWindow.focus() hasn't fired yet
  // > 400 ms — visible flash for the user
  setTimeout(
    () => runJump({ kind: "ghostty-tab", ancestorPids }),
    FOCUS_RESTORE_DELAY_MS,
  );
}
```

This works because Wispr Flow's text-paste path uses Accessibility /
CGEventPost against the **frontmost window at the moment of paste**
(i.e. when the user finishes speaking), not at the moment of
recording start. So as long as we restore Ghostty focus before the
user finishes speaking, the transcribed text lands in Ghostty.

ClaudeDeck has all the plumbing for this restore: `daemon/src/ghosttyFocus.ts`
already implements `runJump({kind: "ghostty-tab", ancestorPids})`,
and the daemon's session registry tracks `ancestorPids` per session.

### Why not implemented yet

The user verified the `-g`-only fix is acceptable in their workflow
("可以了，非常好"). Wispr Flow's `hubWindow.focus()` impact varies
based on whether the hub window is visible at the time:

- Hub window already hidden / minimised → focus shift is
  effectively invisible; user perceives no problem.
- Hub window visible somewhere on screen → focus visibly steals to
  Wispr Flow.

Implementing the focus-restore preemptively adds:

1. A 200–400 ms window where focus visibly flickers to Wispr Flow.
2. A dependency on knowing the "intended target session" at the
   moment of press — currently the plugin doesn't pass that to the
   daemon (`wispr-flow:start` carries no sessionId).
3. Cold-start handling: first-launch Wispr Flow takes longer than
   400 ms to settle, breaking the fixed-delay assumption.

If a user reports the focus steal in practice, the implementation
path is:

- Plugin: include `focusedSessionId` in the `wispr-flow:start` /
  `wispr-flow:stop` WS commands so the daemon knows where to
  restore focus to.
- Daemon: after the `open` spawn, schedule `runJump` with the
  session's `ancestorPids`. Both start and stop need the restore
  (Wispr Flow's `hubWindow.focus()` runs on every deeplink).
- For cold-start robustness, replace the fixed `setTimeout` with
  an `NSWorkspaceDidActivateApplicationNotification` listener via
  bun:ffi — restores focus the moment Wispr Flow finishes
  activating, not after a hard-coded delay.

### Stop deeplink semantics worth verifying

The stop handler's precondition is `status === Listening &&
isLocked`. If the start path doesn't set `isLocked = true` when
invoked via deeplink (vs hotkey), `stop-hands-free` would no-op
and the user would be stuck with hands-free running.

Verify if you observe stuck-recording behavior:

```bash
# Wispr Flow's analytics log (path may vary)
ls "$HOME/Library/Logs/Wispr Flow/"
# Look for DeeplinkStopHandsFree events with success:false
```

If `reason: not_in_hands_free_mode` appears, file a bug with Wispr
Flow asking them to set `isLocked` consistently across the deeplink
and hotkey start paths.
