# Capture notes (extension, F3)

How the Chrome extension captures audio, and what the S3 spike and F3 measured. Code: `extension/`.

## Using it

| Action | How |
|---|---|
| Arm a tab | Press **⌥⇧S** in the tab (arms it and marks in), or toolbar icon → **Arm this tab** |
| Mark in / out | **⌥⇧S** (Chrome must be focused) |
| Mark from any app | **⌘⇧9** (Ctrl+Shift+9 on Windows/Linux). Only works on an already armed tab: global shortcuts cannot grant tab capture |
| Save the last 30 s | Popup → **Save last 30 s**, or bind "Save the last 30 seconds" at `chrome://extensions/shortcuts` |
| Get the WAV | Popup → **Download WAV** (the marked region, byte-exact) |
| Rebind keys | `chrome://extensions/shortcuts` |

## Pipeline

1. `tabCapture.getMediaStreamId` → offscreen document (`USER_MEDIA`) → `getUserMedia` → `AudioContext` at the **output device rate**.
2. The stream goes to `destination` (the tab stays audible) and to `ring-worklet.js` (180 s, Float32, absolute frame counter since arming).
3. Mark out: the whole ring up to the out mark → WAV PCM s24le at `ctx.sampleRate` → SHA-256 of the whole file → `capture-meta/1`.
4. Record + WAV are committed to IndexedDB (`crate-capture` → `outbox`, `audio`) in one transaction **before** any upload.
5. The service worker POSTs `multipart/form-data` (`meta` = JSON text, `audio` = `buffer.wav`) to `http://127.0.0.1:47823/v1/captures`, oldest first. 2xx → `done` (deleted after 24 h); 400/409/413/415 or `retryable:false` → `dead`; anything else stays `pending` and is retried every minute. `uploading` older than 2 min resets to `pending`.

The offscreen document holds all capture state (armed tab, in mark, timeline). The service worker is suspended after ~30 s idle, so it asks the offscreen doc instead of trusting its memory.

## Frames

- `region.in_frame/out_frame`: frames of the uploaded buffer (frame 0 = first sample of `buffer.wav`). The buffer ends at the out mark.
- `timeline[].frame`: **absolute** ring frames since arming (monotonic, no rebasing on wrap). `capture_health.buffer_start_frame` is the absolute frame of buffer frame 0, so `buffer frame = frame − buffer_start_frame`. The latest track event at or before the buffer start is kept.
- An in mark older than the ring is clamped to the oldest held frame: `capture_health.clamped_start = true`.

## SILENT_CAPTURE (R1)

If the region peak is exactly 0, or the tab was muted at any point during the region:
- the badge turns red `SIL`, a persistent system notification is shown, the popup shows the cause in red;
- the capture is still uploaded with `capture_health.peak` / `tab_muted` set, so the service inserts it red and never analyses it.

A muted tab at arm time shows a red `MUTE` badge and a notification immediately.

**Finding (F3, Chromium 161, headless and headed):** muting the tab with Chrome's tab mute does **not** silence the capture (peak 0.50 on a 0.5 sine), and the user still hears it through the offscreen playback. Only the browser-wide `--mute-audio` flag gives digital silence. So the "muted tab" rule raises a red on audio that is actually fine. Kept as specified; leader to decide whether `tab_muted` alone should stay red.

## Local network access (LNA) and CORS

| Build | SW POST 12 B | Capture upload (multipart) | Server saw |
|---|---|---|---|
| `host_permissions: http://127.0.0.1/*` | 200 | `done` | both POSTs, `Origin: chrome-extension://kgbhjcpfldnmldjocipmbjbfhdpebhef` |
| no host permission (`S3_NO_HOST=1`) | `Failed to fetch` | stays `pending` (network) | **both POSTs arrived anyway** (multipart is a CORS simple request; only the response is blocked) |

No LNA prompt or `Access-Control-Request-Private-Network` header in Chromium 161. Keep the host permission. Because a page can also send a simple multipart POST, the service's `Origin` check (403 `forbidden_origin`) is what protects `/v1/captures`. Branded Chrome 159 is untested (manual).

## Other S3 facts

- Lossless: correlation 1.000, SNR ≈ 80 dB (the tab path is ~16-bit internally), duration within ±5 ms.
- The first captured frame is 24–33 ms behind the media clock.
- A 48 kHz source on a 44.1 kHz output is resampled by Chrome (79 dB SNR, not bit-exact).
- `<audio loop>` is not sample-continuous at the loop seam (test-only issue).
- Branded Chrome ≥ 137 ignores `--load-extension`: e2e runs on Chromium / Chrome for Testing.

## Tests

```bash
cd extension && npm ci && npx playwright install chromium
npm test                                  # vitest
CONTRACTS_DIR=../contracts npm test       # + capture-meta schema (automatic once contracts/ is merged)
npm run e2e                               # wxt build + Playwright (7 tests, ~26 s, plays tones quietly)
MARK_SECONDS=200 npx playwright test -g lossless   # ring wrap (~4 min)
node scripts/hotkey-probe.mjs 120         # manual: press ⌥⇧S in the window
S3_NO_HOST=1 npx wxt build && node scripts/lna-probe.mjs .output-nohost/chrome-mv3
```
