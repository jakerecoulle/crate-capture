# F13 quality done-check (PR #100, branch team/f13-alerts @ 8151d5a)

Checker: quality. Date 2026-12-21. Ran the tests myself in a clean worktree.

## Evidence

- `pytest -m "not slow and not mac"`: **1420 passed**, 25 deselected. `tests/unit/alerts`: 99 passed, 1 (mac) deselected. `ruff check`: clean.
- `gh pr checks 100`: service, golden, ci-ok pass; other jobs skipped (path filter).
- Real osascript: only `tests/unit/alerts/test_alerts_mac.py` (marker `mac`, opt-in via the S4 conftest, absent from CI and `make test`). Root `tests/conftest.py` autouse swaps in a recording runner and platform linux; every unit Notifier gets a fake runner. The only other real subprocess calls are `sleep 30` (runner timeout test) and a python import check. **Holds.**

## Acceptance (implementation.md F13 row) -> test

| Criterion | Tests | Status |
|---|---|---|
| Yellow -> one notification, coalesced <= 1 / 10 s, summary "n captures need review", none dropped (A7) | n01, n02, n03_n05 (burst of 20 exact count), n04, n06 (timer, no later call), n07 + lifespan flush, window_after_summary | tested |
| Red immediate, never merged into yellow (A7); N2: first 5 reds / 60 s immediate, more merge within 10 s, none dropped; system reds deduped by code 60 s, failed send not counted as dup | n2_first_five..., n2_red_burst_never_merges..., n2_red_summary_failure..., n2_shutdown_flushes_pending_reds, n2_system_red_deduplicated_60s, n2_system_red_failure_not_deduplicated, n2_capture_reds_never_deduplicated, n2_notify_without_capture_id | tested |
| Green -> none; unknown level fails loud | n40, n42 | tested |
| osascript via argument list, no shell, constant script, injection-safe | n30_n33, n31, n34-n36, n28 args (stdin DEVNULL), mac real hostile-title run (bench: canary not created) | tested |
| Failure -> `ALERT_FAILED` recorded, ERROR log, `/status` error | n11_n16, n12-14 params, n21 (recorded once, by F6), n19 throttle, n17_n18_n24 (integ), n23, n15_linux_status_is_honest | tested |
| Never blocks delivery | n20, n25_x02, n25 unit, n27 (50 threads) | tested |
| terminal-notifier fallback | n22 x3, s3 x2 | tested |
| LaunchAgent visibility on the Mac (N60/N61) | none automated; bench: terminal send_test OK (rc 0, 90 ms); user confirmed banners seen (review N4) | **open: launchd leg deferred to F15/F20** |

## Review items

| Item | Fix | Test | Verdict |
|---|---|---|---|
| S1 reds starve yellow summary | fixed deadline, reds do not touch yellow window | s1_reds_every_9s..., s1_summary_deadline_fixed | fixed + tested |
| S2 in-flight summary at shutdown loses ALERT_FAILED | shutdown waits (bounded) | s2_shutdown_waits..., s2_shutdown_wait_is_bounded | fixed + tested |
| S3 terminal-notifier `-` values | ZWSP prefix | s3_terminal_notifier_values_neutralised, s3_plain_values_untouched | fixed + tested |
| S4 bare pytest shows banner | conftest deselects mac unless `-m mac` | s4_mac_tests_are_opt_in | fixed + tested |
| N1, N2, N3 | done (N3: sink cleared at shutdown) | n1_*, n2_* | fixed + tested |
| N4 banner never seen | user confirmed | manual | closed |

## Silent-failure paths

- Immediate failure -> `notify` False -> `AppContext.raise_alert` (app.py:95-100) records `ALERT_FAILED` -> `/status.last_errors`. Tested end to end (n17_n18_n24).
- Deferred summary failure -> failure sink (`ctx.record_error`, app.py:199) -> `ALERT_FAILED` per covered capture, coalesced (n08_failed_summary_reaches_last_errors_coalesced, n2_red_summary_failure).
- Rollover: `/status.alerts.ok=false` persists after 11 later errors push the row out (n18).
- In-flight at shutdown (S2), crash in `_send_pending` (n1), timer crash (timer_crash_is_logged) all covered. **No silent path found.**

## Definition of done

| Item | State |
|---|---|
| Acceptance criteria met | yes (launchd leg excepted) |
| Unit tests pass | yes (1420 / 99) |
| Bench recorded | yes (bench.md) |
| Peer review approved | yes (review.md; S1-S4 fixed after approval, re-tested) |
| Assurance test plan passed | test-plan.md exists and its CI cases are covered; **no assurance run report on the branch** (N60-N65, X01, X03, X04 not recorded) |
| Docs updated | **partial**: module docstring only. No `docs/operations.md` entry for red-burst merging, A2 (kill -9 loss), `send_test()`, Focus/permission caveat; `status.v1.json` lacks `alerts` |
| No unresolved blocker/major | none |

## Follow-ups to log in `.team/followups.md`

1. N61: verify a banner from the launchd service (F15/F20); record terminal-notifier fallback in `docs/operations.md`.
2. Docs: red-burst/system-red dedupe rules, A2, Focus/permission (N62/N63), `send_test()`.
3. `status.v1.json`: add `alerts {ok,last_failure_at}`.
4. `crate-capture alert-test` CLI (A6, F15); popup banner (F9).
5. X01/X03/X04 cross-feature checks at integration / F20.

## Verdict: **PASS**

All in-scope acceptance criteria are tested, S1-S4 and the N2 ruling are fixed and tested, no silent failure path remains, and no test calls real osascript outside the opt-in `mac` test. Traceability: F13 -> tested (verified after the launchd check, F15/F20). Merge is not blocked; the follow-ups above must be logged before release.
