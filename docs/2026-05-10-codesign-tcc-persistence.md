# Persisting Accessibility grants across rebuilds

**Date:** 2026-05-10
**Status:** Solved — `./install.sh` detects a user-created self-signed
Keychain cert and uses it instead of ad-hoc signing.
**Cost:** One-time 3-minute Keychain Access setup. No Apple
Developer Program needed.

## TL;DR

```bash
# One-time setup
# Keychain Access → Certificate Assistant → Create a Certificate…
#   Name:              ClaudeDeck Code Signing
#   Identity Type:     Self Signed Root
#   Certificate Type:  Code Signing
#   Override Defaults: NO (just click Create)

# Then
./install.sh
# Look for:  signed-with: ClaudeDeck Code Signing (TCC grant survives rebuilds)
```

After that one-time setup, every `./install.sh` reuses the same cert,
the daemon's codesign requirement stays stable, and macOS TCC keeps
the Accessibility grant alive between rebuilds.

## Why this is needed

Every `./install.sh` recompiles the daemon and re-codesigns the
bundle. Without the cert, macOS TCC invalidates the user's
Accessibility grant on every rebuild — symptoms:

- `osascript: click error -1719: osascript is not allowed assistive
  access.` in `~/.claudedeck/daemon.log`
- Stream Deck slot presses no longer jump to the right Ghostty tab
- The arrow-key buttons stop synthesizing keystrokes

The user then has to open System Settings → Privacy & Security →
Accessibility and either toggle the daemon entry off/on (sometimes
works, sometimes doesn't) or remove it and re-add via the `+`
button (always works but tedious).

### Root cause: cdhash in the designated requirement

Ad-hoc `codesign --sign -` produces a *designated requirement* (DR)
that pins to the binary's cdhash:

```
designated => cdhash H"<hash>"
```

`cdhash` is the SHA-256 of the code directory inside the Mach-O,
which is itself derived from every page of the binary. Bun's
`--compile` output is non-deterministic ([oven-sh/bun#29120](https://github.com/oven-sh/bun/issues/29120)),
so even an unchanged-source rebuild produces a new cdhash.

When TCC stores a grant, it stores the DR alongside the path. On
next launch it computes the running binary's DR and compares. New
cdhash → DR mismatch → grant doesn't apply → silent denial. Our
`--identifier com.nickboy.claudedeck.daemon` doesn't help because
ad-hoc DRs don't *anchor* on identifier — they anchor on cdhash.

### Why the cert fixes it

Signing with a self-signed cert changes the DR to:

```
designated => identifier "com.nickboy.claudedeck.daemon" and anchor <cert>
```

No cdhash. The DR pins to the cert's SHA-1 (stable while the cert
exists in your Keychain) plus the bundle identifier. Every rebuild
produces the same DR → TCC csreq cache hits → grant carries over.

This is the same trick yabai, skhd, and AeroSpace use. It works
because TCC trusts whatever code currently has that DR, not whatever
code originally received the grant — which is fine because the only
thing controlling the DR is your Keychain, and your Keychain is
protected by your user account.

Apple DTS thread [#727984](https://developer.apple.com/forums/thread/727984)
documents the cdhash behavior. yabai's [issue #999](https://github.com/koekeishiya/yabai/issues/999)
documents the cert workaround.

## Step-by-step setup

### 1. Create the cert (one-time, ~3 min)

1. Open **Keychain Access** (Cmd+Space → Keychain Access).
2. Menu bar: **Keychain Access → Certificate Assistant → Create a
   Certificate…**
3. Fill in the dialog **exactly**:
   - **Name:** `ClaudeDeck Code Signing` (must match what
     `install.ts` searches for)
   - **Identity Type:** `Self Signed Root`
   - **Certificate Type:** `Code Signing`
   - **DO NOT** check "Let me override defaults" — click **Create**.
4. Click **Continue** → **Done**.

The cert is now in your default keychain (`login.keychain-db`).

### 2. Verify the cert is visible to codesign

```bash
security find-identity -p codesigning
# Should list:
#   1) <40-char hex>  "ClaudeDeck Code Signing" (CSSMERR_TP_NOT_TRUSTED)
#      1 identities found
```

The `(CSSMERR_TP_NOT_TRUSTED)` is **expected and harmless** for a
self-signed root. `codesign` happily uses untrusted identities to
sign (it only refuses to verify someone else's signature against
an untrusted chain). The cert will produce the cert-anchored DR
we need.

If you'd prefer to silence the warning, double-click the cert in
Keychain Access → expand Trust → set Code Signing to "Always
Trust" → close (login password prompt). Optional cosmetic step;
the daemon works either way.

If the cert isn't listed at all, see Troubleshooting below.

### 3. Re-run install

```bash
./install.sh
# Look for the line:
#   signed-with: ClaudeDeck Code Signing (TCC grant survives rebuilds)
```

The ad-hoc warning block no longer appears.

### 4. Grant Accessibility (one-time)

This part still has to happen once — TCC is user-intent-gated, no
API exists to grant programmatically. After the cert-signed install:

1. System Settings → Privacy & Security → Accessibility
2. Click `+`, navigate to `~/.local/bin/ClaudeDeckDaemon.app`,
   click Open.
3. Toggle the entry ON.
4. `make disable && make enable` (or
   `launchctl kickstart -k gui/$UID/com.nickboy.claudedeck`).

From now on, `./install.sh` re-runs won't reset this grant.

## Verification

After the cert is installed:

```bash
# Sign should reference the cert, not be 'adhoc'
codesign -dvv ~/.local/bin/ClaudeDeckDaemon.app 2>&1 | grep -E "Authority|Signature"
# Expected:
#   Authority=ClaudeDeck Code Signing
#   Signature=Mach-O thin (...) <not adhoc>

# After a full rebuild, the DR should be stable
codesign -d --requirements - ~/.local/bin/ClaudeDeckDaemon.app 2>&1 | tail -3
# Expected (modulo whitespace):
#   designated => identifier "com.nickboy.claudedeck.daemon"
#       and anchor apple generic and certificate leaf[subject.CN] = "ClaudeDeck Code Signing"
# Note the lack of `cdhash H"..."` — that's the win.
```

Run `./install.sh` twice in a row. Press a Stream Deck slot
between runs. Jump-to-tab should keep working without re-granting
Accessibility.

## The 5% failure case

Reported on the yabai issue tracker and AeroSpace community:
occasionally TCC still invalidates the grant after a brew upgrade
or system update, even with the cert. The cause is suspected to be
a Keychain "trust settings refresh" — the cert's SHA-1 doesn't
change but TCC briefly re-evaluates everything.

Recovery is the same manual process we relied on before:

1. Open System Settings → Privacy & Security → Accessibility.
2. **Remove** the daemon entry via `−`.
3. **Re-add** via `+`, navigate to the .app bundle, click Open.
4. `make disable && make enable`.

The daemon's startup preflight (lines 47-90 of `daemon/src/index.ts`)
catches this case automatically: it opens the panel for you and
prints the recovery steps to daemon.log.

## Troubleshooting

### `security find-identity` doesn't list the cert

You might have run Certificate Assistant with **"Let me override
defaults"** checked, which lets you accidentally produce a
non-codesigning cert. Delete the cert from Keychain Access and
recreate exactly per the steps above.

### codesign fails with "ambiguous (matches more than one identity)"

You have multiple certs named "ClaudeDeck Code Signing" — likely
from a previous attempt. Delete the older one in Keychain Access
(right-click → Delete).

### Cert exists but install still says "ad-hoc"

Two possible causes:

- The cert is in a non-default keychain. Run
  `security list-keychains` and confirm `login.keychain-db` is in
  the list. `findSigningCert()` (in `cli/src/install.ts`) runs
  `security find-identity -v -p codesigning` with no `-s` flag, so
  it scans all keychains visible to the user — but a custom
  keychain not in the search list will be invisible.
- The cert name doesn't exactly match. The string `findSigningCert`
  searches for is `"ClaudeDeck Code Signing"`. Trailing space,
  extra characters, or differently-cased "Code Signing" won't
  match. Rename in Keychain Access if needed.

### Codesign with the cert succeeds but TCC still resets

If you've already granted Accessibility under the ad-hoc identity
before installing the cert, that grant points to the wrong DR.
Clean state and re-grant:

```bash
tccutil reset Accessibility com.nickboy.claudedeck.daemon
```

Then follow step 4 of the setup (System Settings → grant).

## Why we don't ship `claudedeck setup --create-cert`

Programmatic cert creation via `security create-keychain` +
`openssl` + `security import` + `security set-key-partition-list`
is technically doable but fragile:

- The cert needs to be in a keychain visible to `codesign`, which
  varies by user setup.
- `security set-key-partition-list` requires the user's login
  password to allow non-Apple binaries (i.e. `codesign` itself) to
  use the private key — the alternative is a per-build password
  prompt.
- macOS Tahoe (`security` v0.10+) has subtle behavior changes
  around interactive vs non-interactive `security` invocations.

For a one-time setup, the Keychain Access GUI takes 3 minutes and
is much more reliable than 50 lines of shell that can break on a
macOS update. Revisit if onboarding becomes a real friction point.

## Related

- `daemon/src/index.ts:47-90` — startup preflight that opens the
  Accessibility pane automatically on -1719.
- `cli/src/install.ts:findSigningCert` — the probe.
- `cli/src/install.ts:defaultCodesigner` — the signing call.
- `CLAUDE.md` "Daemon ships as a `.app` bundle" — bundle layout
  rationale. Still required; this cert solves rebuild-grant
  persistence, the bundle solves path-stability.
