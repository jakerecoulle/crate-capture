# Capture notes (extension, F3)

How the Chrome extension captures audio, and what the S3 spike and F3 measured. Code: `extension/`.

## Using it

| Action | How |
|---|---|
| Arm a tab | Press **⌃⇧S** in the tab (arms it and marks in), or toolbar icon → **Arm this tab** |
| Mark in / out | **⌃⇧S** (Chrome must be focused) |
| Mark from any app | **⌘⇧9** (Ctrl+Shift+9 on Windows/Linux). Only works on an already armed tab: global shortcuts cannot grant tab capture |
| Save the last 30 s | Popup → **Save last 30 s**, or bind "Save the last 30 seconds" at `chrome://extensions/shortcuts` |
| Get the WAV | Popup → **Download WAV** (the marked region, byte-exact) |
| Rebind keys | `chrome://extensions/shortcuts` |

## Pipeline

1. `tabCapture.getMediaStreamId` → offscreen document (`USER_MEDIA`) → `getUserMedia` → `AudioContext` at the **output device rate**.
2. The stream goes to `destination` (the tab stays audible) and to `ring-worklet.js` (180 s, Float32, absolute frame counter since arming).
3. Mark out: the whole ring up to the out mark → WAV PCM s24le at `ctx.sampleRate` → SHA-256 of the whole file → `capture-meta/1`.
4. Record + WAV are committed to IndexedDB (`crate-capture` → `outbox`, `audio`) in one transaction **before** any upload.
5. The service worker POSTs `multipart/form-data` (`meta` = JSON text, `audio` = `buffer.wav`) to `http://127.0.0.1:47823/v1/captures`, oldest first. 2xx → `done` (deleted after 24 h); 400/409/413/415/422 or `retryable:false` → `dead` (422: the stored bytes cannot change, so a retry would fail again); anything else stays `pending` and is retried every minute. `uploading` older than 2 min resets to `pending`.

The offscreen document holds all capture state (armed tab, in mark, timeline). The service worker is suspended after ~30 s idle, so it asks the offscreen doc instead of trusting its memory.

## Frames

- `region.in_frame/out_frame`: frames of the uploaded buffer (frame 0 = first sample of `buffer.wav`). The buffer ends at the out mark.
- `timeline[].frame`: **absolute** ring frames since arming (monotonic, no rebasing on wrap). `capture_health.buffer_start_frame` is the absolute frame of buffer frame 0, so `buffer frame = frame − buffer_start_frame`. The latest track event at or before the buffer start is kept.
- An in mark older than the ring is clamped to the oldest held frame: `capture_health.clamped_start = true`.

## Mark latency (M3)

The ring receives audio before it reaches the speakers, so a mark taken "now" would land late by the output latency. Both marks are shifted earlier by `ctx.outputLatency` (when > 0, else `ctx.baseLatency`) plus the user setting `mark_offset_ms` in `chrome.storage.local` (default 0; raise it for Bluetooth headphones). The total is recorded as `capture_health.mark_latency_ms` (never negative).

Measured (Chromium 161, built-in output): applied latency 32 ms; the region then starts 29 ms before the media clock, which is the tab-capture pipeline delay seen in S3. `mark_offset_ms = 200` moves the start by 203 ms.

## Failures are loud (M1, M4)

| Code | When | What the user sees |
|---|---|---|
| `STORAGE_QUOTA` / `CAPTURE_SAVE_FAILED` | the IndexedDB write fails at mark out | red `ERR` badge, notification, red popup line; the in mark is kept, so ⌃⇧S again retries while the audio is still in the ring |
| `CAPTURE_STREAM_ENDED` | the capture track ends, or the ring frame stops advancing (or stops answering: each query times out after 1 s) for 3 s | red `ERR` badge, notification; the tab is disarmed |
| `CAPTURE_STALLED` | a ring query (mark: 1 s, whole-ring read: 5 s) times out, or the capture is stopped while a mark is pending | red `ERR` badge, notification; the in mark is kept; later marks are never blocked, and re-arming restores marking |
| `SERVICE_UNREACHABLE`, dead letters | see the uploader section below | |
| `CAPTURE_NOT_RUNNING` | arming: the audio did not start within 5 s | arming fails with that error |
| `CAPTURE_NO_INPUT` (F3b) | while armed, before any mark: the worklet input has had no channels for 3 s (always red), or exact digital silence for 3 s while Chrome reports sound in the armed tab, or in another tab when the armed tab has played nothing since arming (a paused sample is not an alert). Judged on the current run only: one empty block never goes red | red `ERR` badge, notification, red popup line plus the live `Input:` diagnostics (silence, sound since arming, track state, empty blocks); cleared when audio arrives, on re-arm, or on disarm. The meter is also recorded in `capture_health.input`; the service adds `CAPTURE_NO_INPUT` only when the region's peak is 0 and the input was dead at mark out |
| `CAPTURE_FAILED` | any other error in a hotkey command, and (F3b) ⌃⇧S on a tab that cannot be captured: the armed tab stays armed | red `ERR` badge, notification |

A second press less than 100 ms after the in mark is ignored (double press). Marks run strictly one at a time (`lib/mark-controller.ts`). Every ring query has a timeout, and disarming rejects all pending queries (`lib/ring-client.ts`). Re-arming a tab releases its current capture first.

## Uploader, badge and alerts (F9)

Code: `lib/uploader.ts`, `lib/api.ts`, `lib/alerts.ts`, `lib/badge.ts`, `lib/alert-codes.ts` (the extension's alert code list, guarded by a test).

**Uploads.** The service worker drains the outbox oldest first, one capture at a time. It retries on a 1-minute alarm, at every worker start, and as soon as the 30 s `/v1/status` poll answers. A retryable failure (network, 5xx, 503, 507) stops the drain, so the order is kept. A final rejection (400, 409, 413, 415, 422, or any `retryable:false`) makes the capture a **dead letter**: the popup lists it with **Download WAV**, **Retry** and **Dismiss from badge**. The record and its WAV are never deleted automatically.

**Alert conditions.** An alert is a condition, keyed by its code. It is notified once, when it becomes active, and stays red until real recovery. **Dismiss notification** in the popup only hides the desktop notification.

| Code | Raised when | Cleared only when |
|---|---|---|
| `SERVICE_UNREACHABLE` | 3 consecutive failed `/health` polls (30 s apart), or 3 consecutive retryable upload failures (the message names the last error code) | `/health` answers (poll side) **and** an upload is answered (upload side). Re-arming, a new capture, a tab ending or a dismiss never clear it |
| `STATUS_UNAVAILABLE` | 3 consecutive `/status` failures while `/health` answers; the review counts are stale ("last updated N min ago" in the popup) | a `/status` call succeeds |
| `OUTBOX_FAILED` | 3 consecutive drain runs fail (IndexedDB errors) | a drain run succeeds |
| `ALERT_FAILED` | a desktop notification cannot be shown; logged as `ALERT_FAILED`; the badge and popup still show the alert | the next notification is shown |
| dead letter (the service's `error.code`, or `AUDIO_MISSING`) | a final rejection | **Retry** succeeds (Dismiss from badge only removes it from the badge) |
| capture codes above (`STORAGE_QUOTA`, `CAPTURE_*`) | see the table above | a re-arm or a good capture; an extension start with no capture session (reload, update, browser restart) moves them to grey history with their time, silently. A past capture's `SILENT_CAPTURE` becomes grey history on re-arm, restart, or once sound reaches the recorder. Messages name the bound shortcut, or say how to set one |

**Badge order** (highest first):

| # | State | Badge |
|---|---|---|
| 1 | any active alert condition / silent last capture | `ERR` / `SIL`, red |
| 2 | dead letters not dismissed | `N!`, red |
| 3 | a mark is open | `IN`, green |
| 4 | needs review (last known counts; a failed or slow poll never lowers them) | red count, else amber count; grey `?` if never known and the service is not answering |
| 5 | calibrating | idle text + `•` |
| 6 | idle | `↑N` (waiting to upload), `ON` (armed) or `OFF` |

The badge tooltip always lists the dead letters, review counts, pending uploads and arm state. **Settings** (popup): service URL (`http://127.0.0.1:<port>` only, the host permission) and `mark_offset_ms` (−500 to 500).

## Storage (M2)

`lib/storage.ts` `checkDurability()` decides from what the browser reports:
- **durable** if `navigator.storage.persisted()` is true (persistence is requested at arm and in the popup), or if `estimate()` shows at least 2 GB of free quota;
- **not durable** (red popup warning) if headroom is below 2 GB, or if the APIs are missing or fail.

In Chromium 161, `persist()` returns false for the extension page, and the quota is 1.3 TB, so the reason is `headroom`. The manifest's `unlimitedStorage` is defence in depth only: a manifest permission is always granted, so it is not used as the check. The arm-time result is stored as `durability` in `chrome.storage.local`.

## SILENT_CAPTURE (R1)

Decided by **peak only** (leader decision, main 1038614). If the marked region's peak is exactly 0:
- the badge turns red `SIL`, a persistent system notification is shown, the popup shows the cause in red;
- the capture is still uploaded with `capture_health.peak = 0`, so the service inserts it red and never analyses it.

`capture_health.tab_muted` is recorded but never sets the level. Measured in Chromium 161 (headless and headed): muting the tab does **not** silence tab capture (peak 0.50 on a 0.5 sine), and the user still hears it through the offscreen playback. Only the browser-wide `--mute-audio` flag (locally; not under PulseAudio on CI) or a silent source gives peak 0.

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
npm run e2e                               # wxt build + Playwright (12 tests; @local-only skipped unless CI_AUDIO_EXACT=1)
CI_AUDIO_EXACT=1 npx playwright test      # everything, see docs/test-local.md
node scripts/hotkey-probe.mjs 120         # manual: press ⌃⇧S in the window
S3_NO_HOST=1 npx wxt build && node scripts/lna-probe.mjs .output-nohost/chrome-mv3
```
