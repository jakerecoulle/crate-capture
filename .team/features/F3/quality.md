# F3 quality done-check (quality lead, 2026-12-21, @ c2fb3ab)

## Verdict: PASS (with logged follow-ups; assurance.md pending, not a block)

## Re-run by quality (not trusting summaries)
| Command | Result |
|---|---|
| `npx vitest run` | 95/95, 11 files |
| `npx tsc --noEmit -p .` | clean |
| `npx wxt build && npx playwright test --grep-invert @local-only` (the CI set) | 12/12, 53 s |
| `CI_AUDIO_EXACT=1 npx playwright test --grep @local-only` | 1/1 (corr 0.99999999, SNR 80.6/80.9 dB) |

## R1: every capture failure alerts loudly, nothing lost silently
| Failure | Alert | Proof |
|---|---|---|
| Region peak 0 (peak-only rule; tab_muted informational) | red `SILENT_CAPTURE`, badge `SIL`, notification, popup line; uploaded with peak 0 so the service skips analysis | e2e "digital silence", "--mute-audio" (asserts alert follows measured peak), "muted tab NOT silent" |
| Save/IDB failure, quota | `CAPTURE_SAVE_FAILED` / `STORAGE_QUOTA`; in mark kept; retry works; no partial record | e2e "failed save is loud"; capture-guard + outbox atomicity unit tests |
| Stream ends | `CAPTURE_STREAM_ENDED`, disarmed | e2e M4; watchdog fake-timer tests |
| Worklet/ring stall (the final major) | `CAPTURE_STALLED`, red ERR badge + notification; in mark kept; queue not wedged; re-arm works | e2e stalled worklet; ring-client (5) and mark-controller (5) fake-timer tests |
| Eviction risk | popup red durability warning | storage.test (6) |
| Upload down | record written to IDB BEFORE upload; pending then done, exactly one POST | e2e outbox test |
Result: all four failure classes alert and are tested; no silent path found. Region peak is computed over the marked region, buffer_start_frame/clamped_start recorded, per spec.

## Accuracy and CI split
- Region length vs SW wall clock within +-50 ms (-3.6..+8.2 ms; 30 s +7 ms). Mark start: raw error 59 ms (32 ms applied compensation + 29 ms tab-capture delay); the test asserts error minus applied latency <= 50 ms (residual ~27 ms). Meets +-50 ms against the page media clock; the oracle is the media clock, not a human ear. 48/96 kHz and Bluetooth outputs are unproven; `mark_offset_ms` is the user escape hatch (tested, shifts 203 ms).
- 440 Hz +-1 Hz (439.9999), 3 SPA clicks (4 tones correct), 200 s ring wrap (bench), WAV s24 header byte-exact, sha matches service-side.
- @local-only split is correct and documented: only the lossless sample-exact check is local (PulseAudio resamples on ubuntu). `docs/test-local.md` lists commands; main's ci.yml has `capture-e2e` with `--grep-invert @local-only` under xvfb. Length, offset, frequency, silence run in CI. Not yet seen green on a real runner for this branch (see follow-ups).

## Definition of done
1 criteria met: yes. 2 unit tests pass locally: yes; GitHub Actions run on this branch not observed. 3 bench recorded: yes (bench.md). 4 peer review: APPROVE 6eabf5a, major fixed c2fb3ab. 5 assurance: test-plan written; run pending (parallel). 6 docs: capture-notes.md, test-local.md present. 7 no blocker/major: none open. 8 traceability updated.

## Gaps (non-blocking, add to followups.md)
1. Manual F3-M01..M11 not run (branded Chrome load-unpacked, popup Arm via real action click, global Ctrl+Shift+9 from another app, 48/96 kHz). R2 stays "tested", not "verified", until a human runs them (F20).
2. Popup calls `persist()` every 1 s refresh (review minor); request once, `estimate()` per tick.
3. `capture-e2e` green on GitHub Actions for this branch must be confirmed at merge.
4. Mark offset on non-built-in outputs: document `mark_offset_ms` in the README setup page.

**PASS**
