# F9 assurance: uploader + badge + popup (PR #94, branch team/f9-uploader)

Verdict: **SHIP WITH FOLLOW-UPS** (no blocker, no major; two minors, one coverage gap).
Date 2026-12-21. Tested a throwaway merge of branch 5aaf00c (the branch tip moved to 19783a6 "R10 ALERT_FAILED, N3 lastAlert migration" while I was testing; that commit was NOT in my run, so rerun `it/` once on the final tip) + main 2779197 (clean, no conflicts; main untouched).
Service under test: the real F6 (`python -m crate_capture.cli serve`) on a temp port with a temp HOME/library. Browser: Playwright Chromium (not branded Chrome), built extension (`wxt build`), real tab-audio capture (arm + mark in/out on a page playing a 440 Hz tone), not injected captures, except where noted.

## Existing suites on the merge

| Suite | Result | Evidence |
|---|---|---|
| Extension vitest | pass | 24 files passed, 1 skipped; 341 tests passed, 2 skipped |
| Service `make test` (F6 and the rest) | pass | 1158 passed, 24 deselected |
| `wxt build` | pass | 76.54 kB total |
| Playwright e2e (capture, uploader, uploader.f6) | pass | 25 passed, 5 skipped (3 bench, 2 `@local-only` audio-exact); includes real-F6 kill -9 bench |
| `tsc --noEmit` | node_modules only | only duplicate `HARFormat*` type errors inside `@types/chrome` / `@wxt-dev/browser`; none in project sources (not compared against main) |

## Integration run (`.team/features/F9/it/f9it.spec.ts`, 8 tests, all pass, ~36 s, run 3 times)

Extension talks to a fault-injecting proxy in front of the real service (rewrites Host for F6's guard; can break only `GET /v1/status`, stall a POST mid-body, corrupt one audio byte, or inject a 4xx). Notifications counted by wrapping `chrome.notifications.create/clear` in the SW, cross-checked with the extension's own log.

| Case | Result | Evidence |
|---|---|---|
| T1 capture then upload, exactly once | pass | one POST, status 202; one service row; 3 extra drains + poll add no POST; sha/state on service |
| T1 needs_review == service `/status` | pass | service `{red:1,yellow:0}`, badge `1` red, armed (review outranks ON); repeated in T3, T5 (`4`, `8`) |
| T2 kill -9 mid-upload (POST held at 64 KB, service SIGKILLed) | pass | record `uploading` -> `pending`; alert absent after failure 1 and 2, `SERVICE_UNREACHABLE` + badge `ERR` red after failure 3; exactly 1 notification (spy and log) across 6+ further failures and polls |
| T2 survives re-arm, dismiss (popup button), tab end | pass | badge stays `ERR` red, alert still active after each; still 1 notification |
| T2 recovery (service restarted, same library) | pass | one row, record `done`, `alert cleared SERVICE_UNREACHABLE` logged once, no second notification; badge then shows the next real alert (`CAPTURE_STREAM_ENDED` from the tab end), as designed |
| T3 break only /status (/health 200) | pass | `STATUS_UNAVAILABLE` raised at the 3rd failed /status (progress `[2: no alert, 3: ERR, ...]`), badge `ERR` red, 1 notification; title says "2 red (last known)" while service says 4 red; popup: "Review count unknown; last known 2 red ... last updated"; clears once on a good /status, badge `4` == service |
| T4 dead letters, permanent 4xx | pass | real F6 422 `AUDIO_MISMATCH` (corrupted byte) and injected 413: both `dead`, badge `1!` then `2!` red, 2 notifications, popup lists both with Download WAV + Retry, 3 extra drains cause no re-POST; Retry delivers both (one row each) |
| T5 badge order through real transitions | pass | disarmed+reviews `6`, armed `6` (review > ON/OFF), in-mark `IN` (> review), +dead `1!` (> IN), +outage `ERR` (> N!), mark-out during outage stays `ERR`, recovery `1!`, after acknowledge review count `8` == service |
| T6 SW stopped mid-queue (A done, B mid-upload, C pending) | pass | all 3 `done`, one service row each, accepted in order A,B,C; log "orphaned upload reset to pending" for B |
| T7 Chrome closed with 3 pending, service down, reopen | pass | 3 rows, one 202 each, ~160 ms after start |
| T8 schemas | pass | 70 checks, 0 failed: every `capture-meta` the extension POSTed; `error` bodies (real F6 422, injected); `status` as received and after recovery; every `capture` served by the service |

Data: `.team/features/F9/it/results.json` (all measurements), spec and config alongside. Run: build, then `cd .team/features/F9/it && npx playwright test -c playwright.config.ts` (needs a `node_modules` link to `extension/node_modules`, not committed).

## Concerns

| # | Severity | Scenario | Evidence | Owner |
|---|---|---|---|---|
| 1 | Minor | Badge is blank (not `?`, `OFF`, or `ON`) for the first moments after the SW starts, until the first poll lands. Test plan R05 wants "never empty-clean". | First `getBadgeText` after launch returned `""` in T1 (before my explicit poll). Short window on a normal start; not seen when /status was already known. | F9 dev |
| 2 | Minor | The service sees more POSTs than the SW issues. Chromium re-sent a POST on a new connection ~150 ms after the first while it was in flight (T2: SW `fetch` count 7, service-side 8); in T6, B shows 202 then 200 within 43 ms. Service is idempotent (`duplicate:true`, one row everywhere), so no data effect, but "one POST per attempt" is not literally true on the wire. | proxy log vs SW fetch spy | F9 dev (document), none needed to fix |
| 3 | Coverage gap (not a defect) | Not run here: a real 10 min outage (bench specs skipped; failure counts, not wall time, were exercised), branded Chrome, real storage quota, OS notification dismissal by click (dismiss done through the popup button), manual M01-M04 on the user's Mac. | n/a | leader: schedule M01-M04 with F20 |

Not defects, for the record: the dead-letter notification count equals the number of dead captures; `chrome.notifications.clear` is called twice for SERVICE_UNREACHABLE in T2 (dismiss, then recovery), while the "alert cleared" event fires once.

## Re-run on tip

Tip 19783a6 (plus assurance commits) merged with main 2779197 in a throwaway worktree: vitest 341 passed, `wxt build` ok, `it/` 8 of 8 pass, 70 schema checks 0 failed. Verdict unchanged: **SHIP WITH FOLLOW-UPS** (concerns 1-3 stand; no new findings).
