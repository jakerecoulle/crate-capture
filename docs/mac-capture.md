# Mac Capture: record any Mac app into Live (#203)

**In plain words:** a small menu-bar app. Press **⌃⌥S** in Spotify, Music, a browser or anything else, press it
again to stop, and the clip lands in Live the same way a Chrome capture does.

```
 any app ──ScreenCaptureKit (audio only)──► Mac Capture.app ──POST /v2/drops (WAV + helper token)──► device in Live
              one app, 48 kHz stereo          outbox + retry       127.0.0.1:47823, same contract
```

| Part | Where |
|---|---|
| Menu-bar app (SwiftUI `MenuBarExtra`, hotkey, ScreenCaptureKit) | `mac/Sources/MacCapture/` |
| WAV writer, PCM conversion, outbox, device client (unit tested) | `mac/Sources/CrateCaptureCore/` |
| `.app` bundle: Info.plist + ad-hoc signature | `mac/scripts/build-app.sh`, `mac/Support/Info.plist` |
| Device side: helper token, `X-Drop-Source: mac` | `device/src/node/helper_token.mjs`, `server.mjs` |
| Contract | `contracts/drop-v2.md`, "Native helper: Mac Capture (2026-12-30)" |

## 1. Capture API: ScreenCaptureKit

| | ScreenCaptureKit (chosen) | Core Audio process tap |
|---|---|---|
| macOS | **13+** | 14.2+ |
| One app only | `SCContentFilter(display:including:[app])` | `CATapDescription(processes:)` |
| Permission | Screen & System Audio Recording (one prompt, well known) | "System Audio Recording Only" (14.4+), newer, less documented |
| Our own sound left out | `excludesCurrentProcessAudio = true` | manual |
| Code | ~120 lines, async API | aggregate device + IOProc plumbing |

ScreenCaptureKit covers macOS 13, 14 and 15+ with one code path and a permission users have seen before. A
process tap would only win on a lighter permission on 14.4+, which is not worth dropping macOS 13.

Settings (`AppRecorder.swift`): `capturesAudio`, `excludesCurrentProcessAudio`, `sampleRate 48000`,
`channelCount 2`. The video side is 2×2 px at 1 fps and ignored (SCK needs a screen output to stay quiet).
Samples arrive as Float32 (usually planar); `PCM.channels` reads Float32 or Int16, planar or interleaved;
mono is copied to both sides; any other rate is resampled to 48 kHz (`LinearResampler`, stateful, so chunked
equals one shot). `CaptureSink` writes 16-bit WAV straight to disk (`WavFileWriter`), so a 5:00 take (≈58 MB)
never sits in memory.

Toolchain: Swift 6.3, Swift Package Manager, language mode 5. The build works with the Command Line Tools; the
tests need Xcode (the CLT ship no XCTest or Testing), so `make mac-test` and `build-app.sh` use
`/Applications/Xcode.app` when `xcode-select` points at the CLT.

## 2. UX: a menu-bar app

A CLI was not needed: `MenuBarExtra` works from a SwiftPM executable once it is wrapped in a bundle with
`LSUIElement` (no Dock icon), so no Xcode project.

| Control | What it does |
|---|---|
| **⌃⌥S** anywhere | Record the app in front; press again to stop. (Chrome's is ⌃⇧S, so no clash.) Carbon `RegisterEventHotKey`: no Accessibility permission. |
| **Record app ▸** | Pick any running app (Spotify in the background, say) |
| Menu-bar icon | ◎ idle · ● `0:42` recording · ↑ sending · ! error |
| Status line | Ready · Recording Spotify 0:42 / 5:00 · Sending… · In Live: track 7, bar 33 · the error and its fix |
| **Not in Live yet** | Takes still in the outbox: Send to Live, Discard |

- 5:00 limit, as in the extension: the take stops by itself and says "(stopped at 5:00)".
- The clip is named after the app's front window title (Spotify shows "Artist – Song"), else the app name.
- If Live is playing at Record, the take carries `X-Drop-At` (the song beats from `/v2/status`), so it lands where
  you pressed Record; otherwise at the playhead. Same rule as Chrome.

## 3. Talking to the device

Same `POST /v2/drops`, same 16-bit WAV, same `X-Drop-Id` / `X-Drop-Name` / `X-Drop-At`. What is new:

| | Extension | Mac Capture |
|---|---|---|
| Proof | `Origin: chrome-extension://…` | `X-Crate-Helper-Token: <per-install secret>`, **no Origin** |
| `X-Drop-Source` | `chrome` | `mac` (only on the helper path) |
| Host check | `127.0.0.1:47823` | unchanged |

- **Secret:** the device writes `~/Library/Application Support/CrateCapture/helper-token` at start: 32 random
  bytes as hex, `0600`, folder `0700`, created once (`ensureHelperToken`). Mac Capture reads it on every send, so
  a new token needs no restart of the app. It refuses a token file owned by another user.
- **Why it's safe:** a web page can't read the file, and can't send a custom header without a CORS preflight that
  carries an `http(s)` Origin, which the device refuses. A token sent *with* any Origin is refused. The Host check
  still blocks DNS rebinding. Other processes running as you can read the file, but they could already drive Live.
- Device tests: `device/test/node/helper_token.test.mjs` (no token, wrong token, token + Origin, wrong Host,
  wrong source, device without a token, idempotent retry).

## 4. Reliability

The outbox is the extension's state machine (`Outbox.swift`, files in
`~/Library/Application Support/CrateCapture/mac-outbox/`, `0600`):

```
waiting ──send──▶ sending ──200──▶ placed (audio deleted after 24 h)
   ▲                 │ Live closed / no token ─▶ waiting  (auto retry every 5 s while < 10 min old)
   │                 │ retryable error        ─▶ failed   (Send to Live)
   └─── Send ────────┘ final error            ─▶ final    (SILENT, TOO_LONG, BAD_AUDIO…)
```

- The take is on disk **before** any network call. A quit mid-send comes back as `waiting`.
- One UUIDv7 per take is the `X-Drop-Id` for every retry, so the device never inserts twice.
- POST timeout 20 s, then poll `GET /v2/drops/{id}`; a 404 there means the device never got it, so POST once more.
- Takes older than 10 minutes never auto-send (nothing lands mid-session by surprise); **Send to Live** does it.
- Trim stays on the device; Mac Capture sends the raw take.

## 5. Distribution

| Path | Steps | Gatekeeper |
|---|---|---|
| **Release zip** | `Crate Capture/Mac Capture.app`, built on `macos-latest` (universal, ad-hoc signed) | asks once (below) |
| **From source** | `make mac-capture` → `mac/build/Mac Capture.app` | no prompt (no quarantine flag) |

**First run of the downloaded app** (it is ad-hoc signed, not notarised):
1. Drag **Mac Capture.app** from the Crate Capture folder to **Applications**.
2. Open it:
   - **macOS 13–14:** right-click (or Control-click) it ▸ **Open** ▸ **Open**.
   - **macOS 15, 26 and later:** double-click it, click **Done** on "not opened", then
     **System Settings ▸ Privacy & Security**, scroll to "Mac Capture was blocked…", click **Open Anyway**,
     enter your password, click **Open**. (Right-click ▸ Open no longer skips the check on 15+.)
3. Press **⌃⌥S** in an app that's playing. macOS asks for **Screen & System Audio Recording** (13–14: "Screen
   Recording"): click **Open System Settings**, turn on **Mac Capture**, then quit and reopen it from the menu bar.
4. macOS 15+ may remind you now and then that Mac Capture can record; choose **Allow**.

**After an update:** the ad-hoc signature changes with each build, so macOS may ask for the permission again
(turn Mac Capture off and on in that list if it says it's on but recording fails).

**What a $99 Developer ID would improve:**
- Notarised: no "not opened" dialog and no Open Anyway step; it just opens.
- A stable signature: the Screen Recording grant survives updates.
- Could ship signed auto-updates (Sparkle) instead of replacing the app by hand.
It would not remove the Screen Recording prompt; every capture app needs it.

CI: `ci.yml` runs `swift test` and the `.app` build on `macos-latest` only when `mac/` or the device's server
files change. `release.yml` adds one short macOS job that builds the app and hands it to the Ubuntu job as a
`ditto` zip (that keeps the executable bit and the signature); `check_zip.mjs --require-mac` checks it is there.

## 6. Privacy

- Audio is recorded **only** between Record and Stop (or the 5:00 cap); the menu-bar dot is red the whole time.
- Only the chosen app's sound. Never the screen (2×2 px frames, discarded), never the microphone.
- Nothing leaves the Mac: the only network call is to `127.0.0.1`; no proxy, no cookies, no analytics.
- Takes are in the outbox (`0600`) until Live has them, then deleted after 24 h. Discard deletes at once.

## 7. Manual test (the human runs this once)

Real capture needs the permission and a playing app, so it is not in CI. Keep it silent:

1. `make mac-capture`, then open `mac/build/Mac Capture.app` (no Gatekeeper prompt from source).
2. **Mute the Mac's output** (menu bar ▸ Sound ▸ volume to 0, or press Mute). ScreenCaptureKit captures the
   app's sound before the output volume, so the take still has audio.
3. Open Live with the Crate Capture device on a track (this writes `helper-token`).
4. Play something in Music or Spotify (muted output), click it, press **⌃⌥S**. Grant **Screen & System Audio
   Recording** when asked, reopen Mac Capture, press **⌃⌥S** again.
5. Wait ~5 s, press **⌃⌥S**. ✓ Status says "In Live: track N, bar M"; a new unwarped track named after the
   window title is in the set; ⌘Z removes it (twice if Live auto-warped the clip, #207).
6. Quit Live, record another take. ✓ "Live isn't open — saved". Reopen Live. ✓ It lands within ~5 s.
7. **Record app ▸ Music** while another app is in front. ✓ Only Music's sound is in the clip.
8. Let a take run past 5:00. ✓ It stops by itself, "(stopped at 5:00)", and lands.
9. Record an app that is silent. ✓ "That was silent — nothing was added".

## Not in scope
- Picking a window or a mix of apps; the microphone; changing the hotkey (a later setting).
- Notarisation (needs the paid Developer ID above).
