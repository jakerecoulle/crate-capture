# S3 bench — Chrome tab capture → lossless PCM

Date 2026-12-20 · macOS 26 arm64 · Node 24.13 · WXT 0.21.5 · Playwright 1.66.1 → Chromium **161.0.8219.4** (Chrome for Testing) · output device: built-in speakers at **44.1 kHz**.
Branch `team/s3-tab-capture`, code in `extension/`.

## Verdict

**The capture path works and is lossless.** Captured WAVs match the source sample-for-sample within 16-bit noise (SNR ≈ 80 dB, gain 1.000, correlation 1.000), with no drops or drift over 180 s. Duration error is ≤ 5 ms against the ±50 ms budget. CI can run it headless. Two traps for the F-feature are listed below (Playwright mutes audio; the capture rate follows the output device).

## Commands

```bash
cd extension
npm ci
npx playwright install chromium                 # downloads the Chromium build that matches Playwright
npm test                                        # vitest: 10 unit tests (wav + ring)
npm run e2e                                     # wxt build + Playwright (2 tests, about 7 s, headless)
HEADED=1 npx playwright test                    # same, with a visible window
SRC_RATE=48000 npx playwright test -g lossless  # 48 kHz source, to check the rate mismatch
MARK_SECONDS=30  npx playwright test -g lossless
MARK_SECONDS=200 npx playwright test -g lossless   # longer than the ring: wrap + clamp (about 4 min)
S3_NO_HOST=1 npx wxt build && node scripts/lna-probe.mjs .output-nohost/chrome-mv3
node scripts/hotkey-probe.mjs 120               # manual: press Alt+Shift+S in the window (see below)
```
Per-run JSON and WAVs are written to `extension/test-results/s3/` (gitignored).

## Results

| Run | Mark span | WAV length | Δ vs SW wall clock | SNR L/R (dB) | Gain | Notes |
|---|---|---|---|---|---|---|
| default, headless, 5 runs | 4 s | 4.005 s | −1.6 … +4.3 ms | 80.6 / 80.9 | 1.000 | encode 10–15 ms (both depths) |
| headed | 4 s | 4.005 s | −1.6 ms | 80.6 / 80.9 | 1.000 | tab audible = true |
| 48 kHz source | 4 s | 4.005 s @ 44.1 kHz | +0.4 ms | 79.0 / 79.1 | 1.000 | Chrome resampled 48 → 44.1 kHz |
| 30 s | 30 s | 30.012 s | +4.8 ms | 80.7 / 80.8 | 1.000 | encode 24 ms, POST 7.9 MB OK |
| 200 s (> ring) | 200 s | **180.000 s** (clamped) | n/a | 80.7 / 80.7 | 1.000 | ring wrapped; `emptyQuanta` 0; encode 105 ms; POST **47.6 MB** OK; no drift over 3 min |
| no allowlist, no gesture | — | — | — | — | — | `getMediaStreamId` refused: "Extension has not been invoked for the current page (see activeTab permission)…" |

- 16-bit files measure about 0.6 dB lower SNR than 24-bit files. Both sit about 80 dB above an Opus-grade ceiling (around 20–30 dB waveform SNR), so the test separates lossless capture from lossy capture. The 80 dB ceiling suggests the tab-capture path is about 16-bit internally (the track reports `sampleSize: 16`). So 24-bit WAV gains nothing in fidelity today; it only adds headroom for later processing.
- **Capture latency:** the first captured frame is 24–33 ms behind the `<audio>.currentTime` read just before "mark in". Marks therefore land about 30 ms later in the music than the media clock. That is harmless for a ±50 ms budget, but worth knowing for downbeat alignment.
- Memory: the ring is 180 s × 2 ch × 44.1 kHz × 4 B = 63.5 MB (69 MB at 48 kHz) in the worklet. A full-ring 24-bit WAV is 47.6 MB.

## The three questions

### 1. WXT and the offscreen entrypoint
Works without config. `entrypoints/offscreen/index.html` (with `<script type="module" src="./main.ts">`) builds to `/offscreen.html` plus a hashed chunk, and `chrome.offscreen.createDocument({url:'/offscreen.html'})` loads it. Files in `public/` (the worklet) are copied verbatim and loaded with `audioWorklet.addModule(chrome.runtime.getURL('/ring-worklet.js'))`. WXT's tsconfig turns on `noUncheckedIndexedAccess`; the spike turns it off.

### 2. Local Network Access when POSTing to http://127.0.0.1
- **With `host_permissions: ["http://127.0.0.1/*"]`:** POSTs from the service worker (12 B) and from the offscreen doc (up to 47.6 MB) succeed in both headless and headed Chromium 161. There is no prompt, no preflight, and no `Access-Control-Request-Private-Network` header. `Origin: chrome-extension://<id>` is sent.
- **Without host permissions:** both POSTs fail with `TypeError: Failed to fetch`. The server sees a POST (simple request) or an `OPTIONS` preflight (audio/wav body). This is plain CORS (the probe server sends no CORS headers). No LNA prompt or header appeared here either.
- → **Keep `http://127.0.0.1/*` in `host_permissions`;** the service needs no CORS or LNA handling for the extension. Unproven: branded Google Chrome 159 (the user's browser), which may apply LNA policy differently from Chrome for Testing 161.

### 3. Sample rate
`AudioContext()` runs at the **output device rate** (44.1 kHz here), and the tab track reports the same rate. A 48 kHz source is resampled by Chrome before we see it. The resampling is high quality (79 dB SNR on band-limited content) but not bit-exact. → **Write the WAV at `ctx.sampleRate`, carry it in the metadata, and never assume 44.1 or 48 kHz.** The service resamples as it needs. If the user's interface runs at 48/96 kHz, the files will be at that rate (untested).

## Hotkey alone (without an action click) — **not proven empirically; expected to work**
- I could not send a real OS keystroke. `osascript` is not allowed to send keystrokes, computer-use grants browsers read-only, and CDP key events go to the renderer, not to browser accelerators. Playwright cannot trigger `chrome.commands`.
- Chromium source (main branch, `extensions/browser/permissions/active_tab_permission_granter.cc`):
  - `GrantIfRequested` adds `kTabCaptureForTab` whenever the extension has the `tabCapture` permission, even without `activeTab`.
  - `ExtensionKeybindingRegistry::CommandExecuted` calls `GrantIfRequested` for named (non-global) commands when a tab is active.
  - So Alt+Shift+S in a focused Chrome window should arm capture on that tab. A `"global": true` command would *not* grant it.
- The code supports this path: on `mark` while not armed, `arm(tab.id, 'hotkey')` runs and the result is logged to `chrome.storage.local.s3log`.
- **To settle it (1 minute, manual):** run `node scripts/hotkey-probe.mjs 120`, focus the window that opens, and press Alt+Shift+S twice. The script prints `armed via hotkey` or `arm via hotkey FAILED`, then `mark in` / `mark out`.

## Traps found
1. **Playwright headless passes `--mute-audio`. A muted tab captures pure digital silence** (peak 0, no error). Fix: `ignoreDefaultArgs: ['--mute-audio']`. In production, a tab the user muted will also record silence. → F-feature: detect a peak of 0 or `tab.mutedInfo.muted` and badge/alert (R1 spirit).
2. **`<audio loop>` is not sample-continuous at the loop seam.** The test uses one long source instead. Not a product issue.
3. Unmuted headless runs play the test tone through the machine's speakers (quietly, a few seconds).
4. `chrome.downloads.download` with a blob URL made in the offscreen doc works. The files land with the requested name in normal Chrome; under Playwright they land as GUID files in `downloadsPath`.

## Not proven
- Hotkey-only arming (above).
- Branded Chrome 159 (`--load-extension` is ignored by branded Chrome ≥ 137, so e2e must stay on Chromium / Chrome for Testing). Manual load-unpacked in the user's Chrome has not been run.
- Real samplette.io / YouTube playback (DRM-free, but untested). SPA navigation keeping the capture alive. Tab close / SW suspension while armed (the offscreen doc keeps the capture alive in theory; the SW was idle less than 30 s in these runs).
- Output devices at 48/96 kHz. Bluetooth output device changes mid-capture.
- GitHub Actions Linux runner (headless audio without a sound card: may need `--use-fake-device-for-media-stream`, or PulseAudio dummy).
