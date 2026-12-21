# F9 bench: uploader + badge + popup

Mac (Darwin 25.5, Playwright Chromium 1260, headless), 2026-12-21. Branch `team/f9-uploader`. Draft PR #94 (CI).

## Commands

```
cd extension
npm ci && npx wxt build
npx vitest run                                    # 166 passed (66 new in tests/unit/uploader/)
npx playwright test --grep-invert @local-only     # CI set: 19 passed, 4 skipped (F3 13 + F9 6)
BENCH=1 npx playwright test uploader.bench        # real alarms, ~17 min → test-results/f9-bench.json
F6_SERVICE_DIR=<f6 checkout>/service F6_PYTHON=<venv>/bin/python npx playwright test uploader.f6   # real F6
```

`uploader.bench.spec.ts` and `uploader.f6.spec.ts` skip themselves unless their env vars are set, so CI runs only `uploader.spec.ts`. Every bench capture is injected with the `injectCapture` test hook plus one drain (what a real mark-out does). Later uploads come only from the worker's own alarms, unless a row says otherwise.

## 1. Outage matrix

| Scenario | Captures | POSTs while down | Stored | In order | Duplicates | Result |
|---|---|---|---|---|---|---|
| Service down 10 min (real time, real alarms), fake service | 3 (at 0, 3.3, 6.7 min) | 0 accepted | 3 | yes | 0 | PASS |
| Browser closed with 2 pending, reopened (E02) | 2 | 0 | 2 | yes | 0 | PASS (start-up drain, no hook) |
| SW killed mid-upload (CDP `stopAllWorkers`, slow response) (E03) | 1 | 2 POSTs, same id | 1 (2nd answer: 200 duplicate) | – | 0 stored | PASS |
| Real F6: service SIGTERM, 2 captures, restart | 2 | 0 | 2 | yes | 0 rows | PASS, delivered 0.2 s after the status poll |
| Real F6: `kill -9` mid-POST of a 50.4 MB capture, 4 delays (5/15/30/60 ms) | 4 | 4 interrupted (NETWORK → pending) | 4 | – | 0 rows (rows 4→7 = one per capture) | PASS, every one redelivered in about 0.21 s, attempts = 2 |

Real F6 = `team/f6-service-core` (stub pipeline) on port 47999, with tmp HOME, run from a scratch worktree.

## 2. Retry timing (plan D2: no exponential backoff)

| Trigger | Period |
|---|---|
| `outbox` alarm | 1 min |
| `status` alarm → drain when `/v1/status` answers and something is pending | 30 s |
| Worker start (any wake: alarm, message, browser start) | each wake |
| Popup "Retry now" / Retry | immediate |

Recovery latency, from the service coming back (at a random alarm phase) to delivery, alarms only, 10 trials:

| p50 | p95 | max | trials (s) |
|---|---|---|---|
| 15.5 s | 29.5 s | 29.5 s | 14.3, 25.0, 9.4, 8.9, 14.3, 9.7, 22.4, 24.5, 15.5, 29.5 |

In the 10-min outage run, the first capture was delivered 1.0 s after the service came back and all 3 within 1.3 s, because a status alarm happened to fire right then.

## 3. Alert latency

| Measure | Result | Spec / ruling |
|---|---|---|
| Service dies → red `ERR` badge + `SERVICE_UNREACHABLE` notification | **60 s** (10-min run) | Ruling: red after 3 failed attempts (about 3 min). It is faster because every worker wake (status alarm every 30 s) also drains |
| Badge during the outage | `ERR`, red | never `ON` |
| Badge after recovery | `OFF•` (disarmed, calibrating) | alert cleared by the first good upload |
| `/status` failing with nothing pending | alert after 3 min of failed polls (unit-tested, `pollAlertAction`) | plan D3 |

## 4. Badge latency

| Path | Result |
|---|---|
| `/v1/status` red count change → badge | 26.9, 21.2, 25.3 s (3 trials, random phase); bound 30 s + poll time |
| Upload ack → badge refresh | same turn: `changed()` polls `/status` and re-renders before `drain()` resolves (E01, F6 run: stub red → badge `1`) |
| Real F6 stub red → `needs_review.red = 1` | 4 ms after the 202 |

## 5. Memory / size

- 50.4 MB capture uploaded to the fake service in 84 ms. The uploader reads one record's audio at a time (unit U23: 20 × 1 MB, one buffer per POST). The dead-letter list reads only the IDB key (`getKey`) and never loads audio, so the popup's 1 s refresh stays cheap.
- `performance.memory` is not available in the service worker (it returned null), so **SW heap during a 50 MB upload is not measured**.
- Build: total 57.3 kB; `background.js` 24.1 kB, popup chunk 6.3 kB.
- Manifest: **no change**. Permissions are still `tabCapture, offscreen, downloads, storage, unlimitedStorage, alarms, notifications`, and host_permissions is still `http://127.0.0.1/*`. `wxt.config.ts` is not touched.

## 6. Acceptance

| AC | Evidence |
|---|---|
| Service down 10 min: every capture uploads exactly once, in order | bench §1 row 1; unit U10/U16; E01 |
| Chrome restart with pending records → delivered | E02; unit U20/U21 |
| 400/409/413/415 → `dead` + Download WAV + Retry | unit U30–U33 (and 422, 403, 421); E04 (popup buttons; the downloaded WAV has a valid header with the right frames; Retry → done) |
| SW survives suspension | E03 (killed mid-upload: no duplicate); R09 (alarms recreated at every start); 10-min run across many worker suspensions |
| Badge: review count; red on any unresolved alert; F3 alerts kept | badge table test (512 combinations); E05; F3 e2e unchanged and green (`ERR`, `SIL`, `ON`) |

## 7. Not measured

- Real storage quota exhaustion (F3 follow-up; F20 manual).
- Branded Chrome and macOS SW eviction timing (headless Chromium only).
- SW heap during a 50 MB upload (no API in the worker).
- Real tab audio on the F9 paths: the captures are synthetic, injected into the outbox. F3's e2e covers the capture → outbox part.
- A 47 MB upload that really takes longer than 2 min (slow disk). D1 makes the 2-min stale window irrelevant inside one worker; the 4-min fetch timeout bounds it.

## 8. CI (draft PR #94)

- Run 50842666040: `capture-e2e` failed on F9-E05. It was a race: the worker's start-up `/status` poll, made before the test set the service URL, was still in flight, and the forced poll returned it. Fix: a forced poll runs again after an in-flight one. The same race affected a settings change.
- Run 50843718540 (head 549f687): `extension`, `capture-e2e` and `ci-ok` are green. F3 e2e and the F9 e2e both run on ubuntu/xvfb.
