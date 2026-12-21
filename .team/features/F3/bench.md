# F3 bench: extension capture core

2026-12-20 · macOS 26 arm64 · Node 24.13 · WXT 0.21.5 · Playwright 1.66.1 → Chromium 161.0.8219.4 (headless, `--mute-audio` removed) · output 44.1 kHz.
Branch `team/f3-capture`.

## Commands
```bash
cd extension && npm ci
npx vitest run                                                     # 58 pass (incl. capture-meta.v1 via ajv on main's contracts/)
npx tsc --noEmit -p .                                              # clean
npx wxt build && npx playwright test                               # 8 pass, 37 s (after merging main 1038614)
npx playwright test -g lossless --repeat-each 5                    # 5 pass
MARK_SECONDS=30  npx playwright test -g lossless                   # pass
MARK_SECONDS=200 npx playwright test -g lossless                   # pass, 3.6 min (ring wrap)
HEADED=1 npx playwright test -g "muted tab"                        # pass
node scripts/lna-probe.mjs .output/chrome-mv3; S3_NO_HOST=1 npx wxt build && node scripts/lna-probe.mjs .output-nohost/chrome-mv3
```
JSON per run: `extension/test-results/f3/`.

## Results against the acceptance criteria

| Criterion | Result |
|---|---|
| Region length ± 50 ms (vs SW wall clock) | 4 s ×6 runs: −3.6 … +8.2 ms; 30 s: +7.0 ms |
| Lossless | correlation 0.99999999, SNR 80.6 / 80.9 dB (L/R), every run |
| 440 Hz peak ± 1 Hz | 440.000 Hz both channels |
| 180 s ring, wrap | 200 s mark → buffer 180.000 s (7 938 000 frames), `clamped_start: true`, `dropped_quanta` 0, correlation 0.99999999, SNR 80.7 dB, upload 47.6 MB `done` |
| Survives 3 SPA next-sample clicks | 4 tracks, each span's tone 330.0 / 439.8 / 550.0 / 660.0 Hz, rms 0.354; timeline `yt0..yt3`, frames monotonic |
| Hotkey alone arms + marks in | e2e (`__cc.hotkey` on an unarmed tab → `in`, second → `out`); real keystroke proven by the user's S3 probe |
| Out with no in = last 30 s | ring held 3.7 s → region = whole buffer, `marked_with: last30` |
| WAV s24le byte-exact header, sha256 | golden header bytes (vitest); service-side sha of the received file == `meta.audio.sha256` (e2e) |
| Record in IndexedDB before upload | service down (503) at mark out → record `pending`, `attempts 1`, nothing accepted; service up → `drain` → `done`, exactly 1 POST; second drain → no POST |
| SW killed mid-capture | CDP `ServiceWorker.stopAllWorkers` after mark in; fresh worker (marker gone) still sees armed + in mark; out → 1 upload |
| Download WAV | equals the byte-exact region slice of the uploaded buffer |
| SILENT_CAPTURE (peak-only, 1038614) | `/silent` page and `--mute-audio` (peak 0): red `SIL` badge + notification + popup alert; uploaded once with `capture_health.peak = 0`. Muted tab: peak 0.50, NOT silent, uploaded normally with `tab_muted: true` |
| LNA | see `docs/capture-notes.md`: with host permission both POSTs work, no prompt; without it the fetch fails but the server still receives the multipart POST |

## Cost of a capture (offscreen, mark out → committed to IndexedDB)

| Buffer | encode s24 | sha256 | IDB commit | total |
|---|---|---|---|---|
| 4 s (1.06 MB) | 9.2–10.4 ms | 1.2–1.9 ms | 22–27 ms | 32–39 ms |
| 30 s (7.9 MB) | 27.5 ms | 6.3 ms | 23.4 ms | 57 ms |
| 180 s (47.6 MB) | 85 ms | 18 ms | 56 ms | 159 ms |

## Findings for the leader
1. **Tab mute does not silence tab capture** (peak 0.50 headless and headed). Accepted: SILENT_CAPTURE is peak-only; `tab_muted` is informational.
2. Region frames are buffer-relative, timeline frames absolute; `capture_health.buffer_start_frame` and `clamped_start` are now in capture-meta.v1 (accepted).
3. Without the host permission the service still receives the POST (simple request); the Origin check is the real guard.

## Not proven
Branded Chrome 159 (load unpacked, popup Arm, ⌘⇧9 global from another app): manual F3-M01..M11. Popup "Arm" relies on the action click granting tab capture (expected from Chromium source, not tested: Playwright cannot click the toolbar). 48/96 kHz output devices. CI under xvfb (F1 owns `ci.yml`).

## Review round (2026-12-21, after merging main with F0 and F2)
- `npx vitest run`: 58/58.
- `CI_AUDIO_EXACT=1 npx playwright test`: 12/12 (53.7 s). `--grep-invert @local-only`: 11/11 (48.2 s).
- Mark latency: applied 32 ms (`outputLatency`/`baseLatency`). The region starts 61 ms before the media clock at mark in: 32 ms compensation plus 29 ms tab-capture delay. `mark_offset_ms=200` moves it by 203 ms.
- `navigator.storage.persist()` returns false on the extension page even with `unlimitedStorage`; the quota is 1.3 TB (unlimited, exempt from eviction).

## CI round (2026-12-21)
- GitHub Actions run **50746719951** (draft PR #91, head 8b7e1e1-era branch tip): `capture-e2e` green (13/13, 1.4 min), `extension` green (vitest 100/100), `ci-ok` green.
- Runner capture delay: 60–164 ms beyond the reported 32 ms latency, varying between launches. The relative offset check (same session) measured 191.6 ms for 208 ms applied.
- Locally, `CI_AUDIO_EXACT=1` passes all 15 tests (including the 2 @local-only tests).
