# F3 assurance (integration test)

Date 2026-12-21. Branch team/f3-capture @ c2fb3ab merged with main @ f67ad73 (F0, F1, F2, F4) in a throwaway worktree; main untouched.

## Verdict: HOLD

Everything passes locally. The `capture-e2e` job is RED on the F1 CI (7 of 12 fail), so the merged tree cannot pass `ci-ok`.

## Results

| Case | Result | Evidence |
|---|---|---|
| vitest (extension) | pass | 11 files, 95 tests |
| Playwright CI set (`--grep-invert @local-only`), local headless | pass | 12/12 |
| Playwright with `CI_AUDIO_EXACT=1` (incl. @local-only lossless) | pass | 13/13; lossless corr 0.99999999 |
| POSTed capture-meta validates against `contracts/schemas/capture-meta.v1.json` | pass | ajv on POSTed hotkey and last30 metas; `mark_latency_ms` present (32). Unit contract test also passes |
| 422 is final | pass | outbox `dead`, exactly 1 POST after two drains, badge ERR, WAV still downloadable. Body `retryable:true` is overridden |
| 500 | pass | stays `pending` (code BOOM), retried, delivered once after recovery |
| Failure injection: IDB quota (simulated `failNextPut`) | pass | red STORAGE_QUOTA, in mark kept, nothing POSTed, no outbox row |
| Failure injection: track ended | pass | red CAPTURE_STREAM_ENDED, disarmed |
| Failure injection: worklet stall, mark during stall | pass | red CAPTURE_STALLED after 1 s, badge ERR, re-arm works |
| Failure injection: service down (connection refused) | partial | record `pending` (NETWORK), retried, delivered after recovery, no data lost. NO red alert: badge stays "ON" (see M2) |
| F1 CI, draft PR #90 from assurance/f3-ci | FAIL | `extension` pass; `capture-e2e` fail (run 50744619071); `ci-ok` fail. PR closed, branch deleted |

## Concerns

1. **Blocker.** `capture-e2e` is red on ubuntu/xvfb/PulseAudio. Failures: M3 latency (region start error 160 ms vs a 50 ms budget, a 128 ms excess); failed-save retry region 1.30 s (wants more than 1.8 s); last-30 region 2.92 s (wants more than 3 s); SPA test "track 0 audible" gets rms 0; muted, digital-silence and mute-audio tests got no upload (`received` empty or undefined). Looks like timing and audio-path assumptions that hold locally but not on the runner (audio starts late or is silent), not necessarily product bugs. Owner: F3 developer, with F1 for the CI audio setup. Fix by hardening the timing/audio assertions or tagging the failing ones @local-only, per the M2 fallback "tested (local)". Re-run the CI to confirm.
2. **Major.** Service down gives no red or visible alert in F3 (record is `pending`, badge "ON", no `lastAlert`). The brief asked for red alerts on service-down. Data is safe. F9 plans a grey `!` badge after 2 minutes, which is not red. Owner: leader to decide whether F9 covers it. Record it in followups.
3. **Minor.** A 422 or other dead upload sets the red badge and a notification, but writes no `lastAlert`. The popup shows the dead state via lastCapture only if it is the latest capture. Owner: F3/F9.
4. **Minor.** IDB quota was tested by injection only (`failNextPut`), not with a real quota-exhausted store. Owner: assurance, manual.
5. **Minor.** `mark_latency_ms` is optional in the schema, so the service cannot rely on it. Owner: F0/F6 contract.

Throwaway test file (not committed): extension/tests/e2e/assurance.spec.ts in /tmp/scratch/scratchpad/f3it (worktree branch scratch/f3-it).

## Developer response (2026-12-21)

1. **Blocker (CI red).** Fixed.
   - Root cause of the short, silent and empty regions: on the runner the AudioContext starts about 1.5 s after arming. The SPA run shows the first track event at ring frame 23 238 when it should have been at about 2 s. Arming now waits until the ring advances (`waitForRing`, max 5 s, else `CAPTURE_NOT_RUNNING`).
   - The absolute M3 offset check moved to a `@local-only` test. The runner adds about 128 ms of unreported capture delay. CI keeps a relative check: offset 200 → start moves 200 ± 15 ms (the CI run measured 199.5).
   - The split is documented in `docs/test-local.md`.
2. **Major (service down).** Fixed. `lib/upload-health.ts` gives `SERVICE_UNREACHABLE` after 3 consecutive retryable failures: red badge, one notification, `lastAlert`. It clears on the next accepted upload. Unit tests (5) and an e2e test cover it.
3. **Minor (422).** Fixed. Any final rejection now calls `raiseAlert`, which sets `lastAlert`.

---

# Re-check 2026-12-21 (fixes at c1be39f, branch head f7caa57, draft PR #91)

## Verdict: SHIP WITH FOLLOW-UPS

Merged f7caa57 with main a015c20 in a throwaway worktree. Results:
- vitest: 100/100 (12 files, includes new upload-health tests).
- Playwright CI set: 13/13.
- Playwright with `CI_AUDIO_EXACT=1`: 15/15.
- PR #91 CI run 50747347544: `capture-e2e`, `extension` and `ci-ok` green. Left open for the leader.

| Earlier concern | Status |
|---|---|
| Blocker: `capture-e2e` red on CI | Fixed. Arming now waits for the ring to run in real time (`waitForRing`, CAPTURE_NOT_RUNNING after 5 s), and CI is green |
| Major: service down gave no red alert | Fixed. `SERVICE_UNREACHABLE` is raised after 3 consecutive retryable failures (about 3 minutes), then cleared on the next success. Covered by e2e test 13 and unit tests |
| Minor: 422 sets no `lastAlert` | Fixed in code (`raiseAlert` on dead). No test asserts `lastAlert` for a 422 |

## @local-only split

Only the absolute offset check (region start within 50 ms of media time minus latency) moved to local-only. The CI version still checks:
- `mark_latency_ms` matches the applied latency (20 ms);
- the 200 ms `mark_offset_ms` shift is applied (20 ms);
- the measured region-start shift equals the applied shift (25 ms).

It runs both marks in one session, so the runner's fixed delay cancels. That is a valid relative test. Passes locally with `CI_AUDIO_EXACT=1` too, so the absolute check still gates local runs. The lossless correlation/SNR test was already local-only. Nothing else was hidden.

## Remaining concerns

1. **Minor.** No test asserts `lastAlert` after a 422. Owner: F3.
2. **Minor.** Absolute mark-latency accuracy on the runner (60 to 164 ms of added delay) is only checked locally and by the manual M3 run. Owner: leader to log in followups.
3. **Minor.** IDB quota is still tested only by injection (`failNextPut`).
