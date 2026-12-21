# S3 plan — Chrome tab capture → lossless PCM (spike)

Scope: prove the capture path only. No metadata scraping, no retry queue, no real service.

| File | Role |
|---|---|
| `extension/wxt.config.ts` | MV3 manifest: `tabCapture offscreen downloads storage`, host `127.0.0.1/localhost`, command `mark` = Alt+Shift+S, fixed `key` → id `kgbhjcpfldnmldjocipmbjbfhdpebhef` |
| `entrypoints/background.ts` | action click → `arm(tabId)`; `getMediaStreamId` → offscreen (USER_MEDIA) → `start`; command `mark` → arm-if-needed (hotkey-alone probe) then mark; on out → `downloads.download(blob URL)` 16 + 24 bit; test hooks on `globalThis.__s3` |
| `entrypoints/offscreen/{index.html,main.ts}` | `getUserMedia(chromeMediaSource:'tab')` → `AudioContext` (default rate) → `destination` (keep audible) + `AudioWorkletNode('ring')`; mark in/out = frame counter read in the audio thread; out → read region → `encodeWav` → blob URLs; optional POST to an ingest URL |
| `public/ring-worklet.js` | `Ring(capacity, channels)` (exported, pure) + `RingProcessor`; 180 s × 2 ch Float32 |
| `lib/wav.ts` | `encodeWav(channels, sr, 16|24)`, `decodeWav(buf)` |
| `tests/unit/*` | vitest: WAV header/length/round-trip/clipping; ring wrap/clamp/silence/mono |
| `tests/e2e/capture.spec.ts` + `signal.ts` | Playwright Chromium, extension loaded, `--allowlisted-extension-id`; local server plays a unique band-limited stereo signal; asserts duration ±50 ms vs SW wall clock, correlation > 0.999 and SNR > 35 dB per channel for POSTed + downloaded files; negative test without allowlist |
| `scripts/hotkey-probe.mjs`, `scripts/lna-probe.mjs` | manual probes |

Edge cases covered: span > ring (clamped to last 180 s), mono input duplicated, no input → silence, samples outside ±1 clipped.
