# Tests that only run locally

The capture e2e suite (`extension/tests/e2e/capture.spec.ts`) runs on CI in the `capture-e2e` job (ubuntu, xvfb, PulseAudio null sink) **except** the exact-audio checks.

| Test | CI (`--grep-invert @local-only`) | Local |
|---|---|---|
| Region length ± 50 ms, outbox before upload, contract, Download WAV | yes | yes |
| Mark latency: region start = media time − applied latency ± 50 ms; `mark_offset_ms` shifts it | yes | yes |
| 440 Hz peak ± 1 Hz, last 30 s, hotkey-alone arm | yes | yes |
| 3 SPA next-sample clicks | yes | yes |
| Silence (peak 0) → SILENT_CAPTURE; muted tab not silent; `--mute-audio` alert follows the peak | yes | yes |
| Failed save alert + retry, double press, stream ended, SW killed | yes | yes |
| **Lossless PCM: correlation > 0.999, SNR > 35 dB** (`@local-only`) | no | only with `CI_AUDIO_EXACT=1` |

Why: on the ubuntu runner PulseAudio resamples/mixes the output, so the captured samples are not bit-faithful to the source (correlation 0.475 in F1's run). Length, offset, frequency and silence survive that; sample-exact comparison does not. Locally (macOS, no resampling) correlation is 0.99999999 and SNR ≈ 80 dB.

Also, under PulseAudio `--mute-audio` does not give digital silence (peak 0.5); locally it does (peak 0). The `--mute-audio` test therefore only asserts that the SILENT_CAPTURE alert follows the measured peak.

## Run locally

```bash
cd extension
npm ci && npx playwright install chromium
npm test                                            # vitest
npx wxt build && CI_AUDIO_EXACT=1 npx playwright test          # all 12, including @local-only
CI_AUDIO_EXACT=1 MARK_SECONDS=200 npx playwright test -g "lossless|region length"   # ring wrap, ~4 min
```
Tones play quietly through the speakers while the suite runs.
