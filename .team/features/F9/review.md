# F9 review (R1): uploader + badge + popup

Reviewer: peer developer. Branch `team/f9-uploader` @ 86b68e3 (main merged; main's later commits touch no extension files).

## What I ran

| Check | Result |
|---|---|
| `npx vitest run` | 22 files, 327 passed, 2 skipped |
| `npx tsc --noEmit -p .` | exit 0 |
| `npx wxt build && npx playwright test` | 19 passed, 6 skipped (bench and real-F6 specs are env-gated). The F3 `capture.spec.ts` suite, including M2 SERVICE_UNREACHABLE, is all green. |

F3 and F10 are not broken. The per-tab timeline chain and the stale-seq drop (`background.ts:450-465`) are byte-identical to main. `lib/meta.ts`, `lib/outbox.ts` and the offscreen code are untouched.

## Blocking

**B1. The single `lastAlert` slot lets a sticky SERVICE_UNREACHABLE be overwritten, or dismissed, and never come back while the service is still down.** This is the D14 bug again, by another route.
- The alerts are written at `background.ts:208-214` (`raiseAlert` overwrites `lastAlert`), `background.ts:150-153` (`clearCaptureAlert`) and `background.ts:509-512` (`dismissAlert` removes any code). The re-alert guards are `pollAlerted` (`background.ts:319-321`) and `uploadHealth.alerted` (`upload-health.ts:26-27`).
- Scenario:
  1. The service is down for 3 min. The poll raises SERVICE_UNREACHABLE and sets `pollAlerted=true`.
  2. The user's tab capture ends, which raises CAPTURE_STREAM_ENDED. It overwrites `lastAlert`.
  3. The user re-arms. `clearCaptureAlert` removes CAPTURE_STREAM_ENDED because it is not sticky.
  4. `lastAlert` is now empty, but `pollAlerted` and `uploadHealth.alerted` are still true, so `pollAlertAction` returns `null` forever.
  5. The badge shows grey `ON` or `↑N` while the service stays down and captures pile up. There is no red alert and no notification until a recovery that may never come.
- Clicking "Dismiss" on SERVICE_UNREACHABLE in the popup has the same result.
- The reverse also happens. SERVICE_UNREACHABLE overwrites a CAPTURE_SAVE_FAILED or STORAGE_QUOTA alert, and recovery then clears it, so the popup never shows that a capture was lost.
- Fix (any one of these):
  - Derive the unreachable state for `badgeFor` from `pollAlerted || uploadHealth.alerted`, not from `lastAlert`.
  - Make `lastAlert` a map keyed by code.
  - In `poll()`, re-assert SERVICE_UNREACHABLE when `pollAlerted` is true but `lastAlert` is not SERVICE_UNREACHABLE.
- Dismissing an unreachable alert should at most silence the notification. It should not hide the state.

**B2. A single failed or slow `/status` poll silently drops a red review count to grey `ON`/`OFF`.**
- Code: `badge.ts:69-79` gates the counts on `statusOk`, and `badge.ts:80-85` falls through to idle. The e2e test asserts this behaviour: `tests/e2e/uploader.spec.ts:239-241` expects `OFF` with `red: 4` and the status down.
- Scenario:
  1. The badge shows `4` on red.
  2. The service is busy analysing, and one `/status` call exceeds the 5 s timeout (`api.ts:6`).
  3. The badge turns grey `OFF` for at least 30 s. If the service stays down, it stays grey for up to 3 min until the poll alert.
- Combined with B1, it can stay grey indefinitely. Only the tooltip says "review count unknown".
- Amendment B1 says unreachable shows a grey `!`. The wave 2 ruling makes that alert louder after 3 failures. Neither ruling allows a quieter badge before the 3 failures.
- R1-safer fix: when `!statusOk` and the counts are known, keep showing the last known count with a stale marker (for example `4?` on red or amber). When the counts are unknown, show a grey `!`. Never show `ON`/`OFF`.
- Update the unit test (`badge.test.ts:13`) and the E05 assertion.

**B3. No test covers how the poll alert and the upload alert interact in `background.ts`.** The reducers are tested on their own (`api.test.ts:89-98`, `upload-health`). The behaviour that matters lives in the wiring:
- `background.ts:319-333`: who clears what, and whether a re-raise happens after an overwrite or a dismiss.
- the single `lastAlert` slot.

B1 slipped through because of this gap. Add an e2e test or a wiring unit test with a mocked chrome:
- outage → CAPTURE_STREAM_ENDED → re-arm → still red;
- dismiss while down → still flagged;
- upload alert plus poll alert → one notification;
- recovery → cleared.

## Should fix

**S1. A drain failure is only logged and never alerted.**
- Code: `uploader.ts:165-166`.
- Scenario: `getAudio` or `transition` throws on every run because of an IndexedDB error or a quota failure on the write after the POST. Every minute, `drain failed` goes to the log. The record stays `uploading` or `pending`, and the badge stays grey `↑N` forever.
- Fix: count consecutive drain failures and raise a red alert (for example `OUTBOX_FAILED`) after 3, the same way as upload health.

**S2. One outage sends two SERVICE_UNREACHABLE notifications.**
- Code: `background.ts:322-326` (poll path, after 3 min) and `uploader.ts:94-98` (upload path, after 3 failed drains, also about 3 min). Their flags are independent and neither checks the current `lastAlert`.
- With captures pending, both fire. Each notification has `requireInteraction: true`.
- Fix: skip the notification when `lastAlert.code` is already SERVICE_UNREACHABLE, or share one flag.

**S3. A poison 5xx blocks the whole queue and is retried every 30 s without limit.**
- Code: `uploader.ts:149` stops the drain on a retryable failure, and `background.ts:333` drains on every good poll.
- Scenario: the service is up (`/status` OK) but returns 500 for one capture. Every later capture waits behind it. The same up-to-50 MB body is re-POSTed every 30 s.
- The alert text "did not accept uploads… Is the service running?" (`uploader.ts:97`) points the user the wrong way when `/status` answers.
- Fix:
  - put the last error code in the message;
  - after N attempts on one record, move it to dead, or skip it and keep its place in the order for the next pass;
  - back off when `/status` is OK but uploads fail.

**S4. When ERR shows, the title omits the dead-letter count and the red review count.**
- Code: `badge.ts:53-57`.
- The tooltip builds `tail` only from pending, unknown count and armed. A user who hovers over ERR does not learn that 2 captures were rejected or that 4 reds are waiting.
- Fix: add the dead count and the review counts to `notes`.

**S5. Two dismissals are needed for one dead letter.**
- Code: `uploader.ts:122-128` and `view.ts:85`.
- A dead letter raises a `lastAlert` (ERR) and also counts in `N!`. "Dismiss from badge" acknowledges the dead letter, but the badge stays ERR until the separate alert "Dismiss".
- This does not hide anything, but users will learn to click Dismiss on everything, which makes B1 worse.
- Fix: either don't put dead letters in `lastAlert` (`N!` already covers them), or clear the matching alert on acknowledge.

## Nits

- `uploader.ts:64`: the MISDIRECTED hint says "use 127.0.0.1 or localhost", but settings refuse `localhost` (D8).
- `background.ts:294`: `changed()` waits for a forced poll (2 HTTP calls) after every `done`. A queue of 10 captures drains with 20 extra serial requests. Polling once at the end of the drain would do.
- `background.ts:418`: the non-forced `poll()` at worker start returns early (under 10 s) without `renderBadge()`. This is harmless today because the badge persists within a session.
- `api.ts:182`: a schema-invalid `/status` (for example an older F6 without `needs_review`) raises "has not answered" while uploads succeed. Say "answered with an invalid status" instead.

## Probed and OK

- Uploads are not lost or duplicated across a worker kill: an orphan `uploading` record goes back to `pending` at drain start, and the re-POST is deduplicated by the service (E03). They are also kept across a browser restart (E02) and across 4xx dead → Retry (E04).
- Retry is a compare-and-swap from `dead` only.
- `AUDIO_MISSING` is now alerted. F3 dropped it silently.
- Dead letters surface as `N!` plus a notification. After a retry fails again, the capture leaves the acked list, so it shows again.
- Badge precedence matches the charter's 2026-12-21 order. Badge renders are serialized.
- `/status` validation never turns into zero counts (`api.ts:85-92`). The popup never says "nothing to review" when the service is unreachable.
- D14: re-arm and a good capture no longer clear SERVICE_UNREACHABLE (`background.ts:150-153`). The B1 overwrite above is the remaining hole.

## Verdict

**CHANGES REQUESTED** (fix B1, B2 and B3; S1 and S2 are strongly recommended because they are R1 alert paths).

## Author response (R1 → R2)

| Item | Status | What changed |
|---|---|---|
| **B1** single `lastAlert` slot | **fixed** (leader ruling) | New `lib/alerts.ts`: a set of active conditions keyed by code, each held by sources (`poll`, `upload`, `capture`, `outbox`). SERVICE_UNREACHABLE clears only on real recovery: `/health` answering clears `poll`, an upload answer (2xx or final 4xx) clears `upload`. A re-arm, a good capture or a tab ending resolve only `capture` conditions. Dismiss hides the notification and keeps the red badge. Both paths re-assert the condition on every failure past the threshold, so it can't be lost. `lastAlert` remains as a mirror of the newest active condition (popup + F3 tests). |
| **B2** failed/slow poll drops the count | **fixed** (leader ruling) | `pollService` checks `/health` first: that decides reachability and counts consecutive failures. It then reads `/status` for the counts. A failed or slow poll keeps the last known counts and calibrating value. The badge shows the last known count (the title says "last known"). If no count was ever known and the service isn't answering, the badge shows a grey `?`, never ON/OFF. After 3 unreachable polls, SERVICE_UNREACHABLE takes over. The time-based `pollAlertAction` is removed. The E05 assertion now expects `4` → `4` → `ERR`. |
| **B3** no wiring tests | **fixed** | 4 e2e tests on the real worker (`uploader.spec.ts` B3-1..4): outage → stream ended → re-arm, still red; dismiss during the outage, still red, one notification; `/status` slower than the timeout with a red count, still red; upload and poll both failing, then recovery: one notification, cleared exactly once. Also new unit tests for `lib/alerts.ts`. |
| S1 drain failure only logged | **fixed** | 3 consecutive failed drain runs raise `OUTBOX_FAILED` (source `outbox`). A good run resolves it. Unit-tested. |
| S2 two notifications per outage | **fixed** | A condition notifies once, when it becomes active (`notify SERVICE_UNREACHABLE` is logged once in B3-4). |
| S3 poison 5xx blocks the queue | **partly fixed; rest logged** | The alert text now includes the last error code and HTTP status, and no longer assumes the service is down. Deferred: moving a record to dead after N attempts, skipping a poisoned head, and backoff while `/status` is OK. Each one either breaks the "exactly once, in order" acceptance or risks an R9 loss, so the leader or user should decide. The user is told within about 3 min (red, with the code). |
| S4 ERR title omits counts | **fixed** | The title always lists dead letters, review counts (marked "last known" when stale), pending count and arm state. |
| S5 two dismissals per dead letter | **fixed** | A dead letter sends a notification and shows as `N!`. It no longer creates an alert condition, so "Dismiss from badge" is the only action. |
| Nit MISDIRECTED hint | fixed | It now says `http://127.0.0.1:<port>`. |
| Nit poll per capture | fixed | `/status` is refreshed once per drain that delivered something (`drained` hook). |
| Nit early return without render | fixed | It renders on the early return. |
| Nit "has not answered" for invalid status | fixed | Reachability comes from `/health`. The popup says "answered with an invalid status" when `/health` answers but `/status` is invalid. |

Runs: vitest 336 passed (2 skipped); tsc clean; Playwright CI set 23 passed, 4 skipped (env-gated bench/F6 specs); `uploader.spec.ts` ×2 repeat 20/20.
