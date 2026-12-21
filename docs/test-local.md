# Tests that only run locally

The capture e2e suite (`extension/tests/e2e/capture.spec.ts`) runs on CI in the `capture-e2e` job (ubuntu, xvfb, PulseAudio null sink) **except** the exact-audio checks.

| Test | CI (`--grep-invert @local-only`) | Local |
|---|---|---|
| Region length ± 50 ms, outbox before upload, contract, Download WAV | yes | yes |
| Mark latency, **relative** (one armed session, two onsets): `mark_latency_ms` recorded; `mark_offset_ms=200` moves the region start by 200 ± 25 ms | yes | yes |
| **Mark latency, absolute**: region start = media time − applied latency ± 50 ms (`@local-only`) | no | only with `CI_AUDIO_EXACT=1` |
| 440 Hz peak ± 1 Hz, last 30 s, hotkey-alone arm | yes | yes |
| 3 SPA next-sample clicks | yes | yes |
| Silence (peak 0) → SILENT_CAPTURE; muted tab not silent; `--mute-audio` alert follows the peak | yes | yes |
| Failed save alert + retry, double press, stream ended, stalled worklet, SW killed, service unreachable | yes | yes |
| **Lossless PCM: correlation > 0.999, SNR > 35 dB** (`@local-only`) | no | only with `CI_AUDIO_EXACT=1` |

Why the split:
- **Exact samples.** On the ubuntu runner, PulseAudio sits in the audio path, so the captured samples are not guaranteed bit-faithful to the source. F1's first run measured correlation 0.475; a later one 0.9998. Length, frequency and silence survive this; a sample-exact comparison does not. Locally (macOS) correlation is 0.99999999 and SNR is about 80 dB.
- **Absolute offset.** On the runner the tab-capture path adds 60–160 ms of delay. The browser does not report it (`outputLatency` 32 ms), and it varies between browser launches. The absolute ± 50 ms check is therefore Mac-only. CI keeps a relative check within one armed session (two onsets, offset 0 then 200 ms), where the delay is constant.
- **Late audio start.** On the runner the AudioContext renders late and in bursts for its first seconds. Arming now waits until the ring advances at real-time speed: two 250 ms windows within ±15 % of the sample rate. The wait is reported as `startupMs` in the arm result, and arming fails with `CAPTURE_NOT_RUNNING` after 5 s. Before this, marks taken right after arming gave short or empty regions on CI.
- **`--mute-audio`.** Under PulseAudio it does not give digital silence (peak 0.5); locally it does (peak 0). The test only asserts that the SILENT_CAPTURE alert follows the measured peak.

## Run locally

```bash
cd extension
npm ci && npx playwright install chromium
npm test                                            # vitest
npx wxt build && CI_AUDIO_EXACT=1 npx playwright test          # all 15, including the 2 @local-only tests
CI_AUDIO_EXACT=1 MARK_SECONDS=200 npx playwright test -g "lossless|region length"   # ring wrap, ~4 min
```
Tones play quietly through the speakers while the suite runs.
