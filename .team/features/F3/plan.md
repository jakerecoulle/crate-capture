# F3 plan: extension capture core

Branch `team/f3-capture` (from `team/s3-tab-capture` + `main`). Stories #12 (arm, ring, audible), #13 (WAV, sha, meta, timeline), #14 (outbox, e2e), #84 (non-Samplette tab).

## Data flow

```
⌥⇧S / popup Arm / action ─► background.ts ─► getMediaStreamId ─► offscreen (owns ALL capture state)
content script (F10) ─{type:'timeline'}─► background ─(armed tab only)─► offscreen stamps ring frame
mark out ─► offscreen: read whole ring [oldest, out) ─► WAV s24 @ ctx.sampleRate ─► sha256 (WebCrypto)
        ─► peak/muted check ─► buildCaptureMeta ─► outbox.put(pending | dead SILENT_CAPTURE)   ◄── IDB write BEFORE upload
        ─► reply {capture_id, state} ─► background uploads (POST /v1/captures multipart) ─► done | dead | pending(retry alarm)
```

The offscreen document is the source of truth for armed tab, in-mark and timeline. The SW is killed after 30 s idle, so it asks the offscreen doc (`ping`) instead of trusting memory.

## Files (F3 owns; F9 extends background/popup later)

| File | Contents |
|---|---|
| `wxt.config.ts` | name, key (id `kgbh…`), perms `tabCapture offscreen downloads storage alarms notifications`, host `http://127.0.0.1/*`, commands `mark` ⌥⇧S, `global-mark` Ctrl+Shift+9 (`global:true`), `last-30` (no key), popup |
| `lib/uuidv7.ts` | `uuidv7(now?, rand?)` |
| `lib/mark.ts` | `MarkState`, `toggle()`, `resolveRegion(in?, out, sr, oldest)` (no in → last 30 s; clamp to ring), `toBufferFrames()` |
| `lib/wav.ts` | + `sliceWav(bytes, inFrame, outFrame)` (region WAV for Download), `peakOf(channels, from, to)` |
| `lib/meta.ts` | `CaptureMeta` type (capture-meta/1), `buildCaptureMeta()`, `normalizeTimeline()` (frames stay absolute since arming; the latest event at or before the buffer start is kept with its absolute frame), message types `TimelineMessage`, `SampletteMeta` |
| `lib/outbox.ts` | IDB `crate-capture`/`outbox`: `put/get/list/update/remove`, `claimNext()` (pending→uploading), `sweep(now)` (uploading > 2 min → pending; done > 24 h → delete), `classifyResponse(status, body)` → done/dead/pending |
| `lib/log.ts` | `log(level, msg, data)` ring of 200 in `chrome.storage.local.log`, `capture_id` when known |
| `entrypoints/offscreen/main.ts` | start/stop/mark/timeline/ping/regionWav; writes outbox |
| `public/ring-worklet.js` | + `peak` tracking unchanged API; `emptyQuanta` |
| `entrypoints/background.ts` | arm (action, popup, hotkey-alone), mark, global mark (armed only), last-30, upload + alarm retry, muted watch, SILENT alert (badge `SIL` red + notification), test hooks `__cc` |
| `entrypoints/popup/{index.html,main.ts}` | Arm, Save last 30 s, Download WAV (last capture region), last-capture status (state, seconds, peak, error) |
| `tests/unit/*` | wav, ring, mark, meta, outbox (fake-indexeddb), uuidv7, classify |
| `tests/e2e/capture.spec.ts` | lossless + region ± 50 ms; 440 Hz ± 1 Hz; 3 SPA nav + timeline; outbox-before-upload (server down → record pending → server up → done); muted tab → dead SILENT_CAPTURE, never POSTed; non-Samplette tab (#84) |
| `docs/capture-notes.md` | S3 + F3 findings, LNA result, shortcuts |

## Contract assumptions (checked against team/f0-scaffold capture-meta.v1 + leader clarifications 0034f53)
- Multipart fields: `meta` = JSON text, `audio` = file `buffer.wav` (`audio/wav`).
- `audio.sha256` = SHA-256 hex of the whole uploaded WAV file (header included).
- `region` frames are relative to frame 0 of the uploaded buffer (schema). `timeline[].frame` is absolute since arming (clarification); `capture_health.buffer_start_frame` relates the two and `capture_health.clamped_start` flags a clamped in mark (both in capture-meta.v1 since 1038614).
- `samplette` is omitted (not null) on a non-Samplette tab; `timeline` may be `[]`.
- SILENT_CAPTURE = region peak exactly 0 (peak-only, main 1038614): uploaded with `capture_health.peak = 0` (the service turns it red and skips analysis), plus red badge `SIL`, a Chrome notification and a red popup line. `tab_muted` is informational.
- Error codes are UPPER_SNAKE (main e7f404c); extension-local codes `NETWORK`, `AUDIO_MISSING`, `HTTP_<n>`.

## Edge cases
Span > 180 s → clamp in to ring oldest. Zero-length region → ignored. Out with no in → last 30 s (or what the ring holds). Hotkey on unarmed tab → arm + mark in. Global hotkey unarmed → notification "press ⌥⇧S first" (global commands cannot grant tab capture). Armed tab closed → stop. Re-arm another tab → old capture stops. Tab muted while armed → immediate warning. SW restart mid-capture → state recovered from offscreen. Upload in flight > 2 min → back to pending.

## Tests / bench
vitest unit (above). Playwright e2e headless Chromium with `--allowlisted-extension-id`, `--mute-audio` removed. Bench: 5× default e2e, 30 s, 200 s wrap, timing of encode+sha+IDB write for a full 180 s buffer, recorded in `bench.md`.
