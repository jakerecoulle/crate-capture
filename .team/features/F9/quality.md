# F9 quality done-check (uploader + badge + popup)

Quality lead, 2026-12-21. Branch `team/f9-uploader`, PR #94, head 5aaf00c. Peer review APPROVE (5097b72) plus the N1 fix.

## Runs (mine, not summaries)

| Check | Result |
|---|---|
| `npx vitest run` (extension) | 24 files passed, 1 skipped; 341 passed, 2 skipped (the skips are env-gated bench) |
| `npx tsc --noEmit` | exit 0 |
| `npx wxt build` | OK, 76.5 kB total |
| `npx playwright test --grep-invert @local-only` | 24 passed, 4 skipped (F6/bench env-gated). F3 `capture.spec.ts` green, F9 `uploader.spec.ts` 11/11 |
| `gh pr checks 94` | `extension`, `capture-e2e`, `ci-ok` pass on run 50852996025; service/device/contracts/plist-lint skipped (path filter) |

## Review rulings, checked

| Ruling | Test |
|---|---|
| Alert conditions are a set keyed by code; cleared only on real recovery | `alerts.test.ts` (clears only when every source recovered; dismiss keeps it active); e2e B3-1, B3-2, B3-4 |
| A slow poll never downgrades | api.test `a slow /status keeps the counts`; badge.test B2; e2e B3-3 |
| 3 failed polls give SERVICE_UNREACHABLE | api.test (consecutive failures); e2e E05 (third failed poll gives `ERR`, popup shows last known 4 red) |
| 3 failed `/status` with `/health` OK gives red STATUS_UNAVAILABLE with stale counts | api.test N1; popup-view N1 (stale line); alert-codes.test; e2e `N1` (one notification, cleared once by a good `/status`) |
| Badge order: alert > dead > IN > review > calibrating > idle | badge.test precedence block plus the 512-combination table (B09); D5 tests; e2e E05 |

## R1 path trace (test-plan F9-R01..R16)

| ID | Silent path | Proving test | Status |
|---|---|---|---|
| R01 | Service down, nothing says so | e2e E01 (red after 3 tries); E05; uploader U10/U16 (one alert per outage) | ok |
| R02 | Alert buried by a later mark or re-arm | e2e B3-1; alerts.test source separation | ok |
| R03 | Dead capture invisible after a later good one | uploader U13/U14; popup-view P10/P11; badge `N!` | ok |
| R04 | Duplicate upload | uploader U40/U42/U45; e2e E03 (2 POSTs, 1 stored) | ok |
| R05 | `/status` bad gives all-clear | api.test R05/B14; badge B2 tests; popup-view P24 | ok |
| R06 | Stale red count stuck | e2e E05 (2 red to 0 clears) | ok |
| R07 | Red masked by a lower state | badge table (every combination) | ok |
| R08 | OFF hides reds or unsent | badge R08; table | ok |
| R09 | Alarms lost on worker restart | e2e R09 | ok |
| **R10** | **Notification create throws, so the alert is lost** | **none** | **GAP** |
| R11 | Dead letter auto-deleted | uploader R11 | ok |
| R12 | Retry loop on a 422 | uploader R12 (plus U30..U33 dead codes) | ok |
| R13 | Retry too slow | no backoff by design (D2); bench p95 29.5 s, max 29.5 s; popup Retry now has a render test only | ok (accepted) |
| R14 | Concurrent uploads | uploader R14/U44 | ok |
| R15 | Badge writers fight | single `renderBadge`; e2e E05, B3-x, F3 e2e `ERR`/`SIL`/`ON` still green | ok |
| R16 | Download on a lost WAV | uploader R16; popup-view R16 | ok |

R10: `background.ts` `notify()` does catch, log at error level, and the badge and popup still show the condition. That is correct by reading, but no test throws from `chrome.notifications.create`. The charter says a failure of alert delivery must itself be loud and the test plan marks R10 P0. No other test proves it.

## Definition of done

| # | Item | State |
|---|---|---|
| 1 | Acceptance criteria mapped to tests | met (bench section 6 and the table above) |
| 2 | Unit tests pass locally and in CI | met |
| 3 | Bench recorded | met. Not measured and stated: SW heap during a 50 MB upload, branded Chrome eviction, real quota exhaustion |
| 4 | Peer review approved | met (R1 changes requested, R2 approved) |
| 5 | Assurance passed | pending in parallel, not a block |
| 6 | Docs updated | **gap (minor)**: `docs/capture-notes.md` lists only the F3 codes. No README or setup text covers the popup (dead letters, settings, alerts) or the badge order. `lib/alert-codes.ts` is the only list |
| 7 | No open blocker/major; minors logged with an id | **gap**: S3 (poison head record, deferred as D16), N3 (legacy `lastAlert` not migrated), and the unmeasured items are not in `.team/followups.md` |
| 8 | Traceability honest | R1 (extension badge channel), R2 and R9 rows now say F9 tested; nothing is `verified` |

## Gaps to close

1. Add a vitest or e2e that makes `chrome.notifications.create` throw and asserts the error log, the badge still red, and the alert still in the popup (R10).
2. Log in `.team/followups.md`: S3 poison-record handling ("Mark as failed" action, backoff while `/status` is OK; user or leader decision), N3, the alert-code doc update in `capture-notes.md`, and the unmeasured bench items.
3. Add a short F9 section to the extension docs: badge order, popup actions, alert codes.

Not a gap: the missing assurance.md. The R1 gate is not touched by F9 (it transports and surfaces results; the silent-error rate belongs to F5/F11).

## Verdict (first pass, 1751ece): BLOCK

Reasons: R10 (an R1 alert-delivery path) has no proving test, and the minors are not logged (DoD 7). Both are small. Re-check after items 1 and 2 land; item 3 can follow with the release docs if the leader accepts it as a logged minor.

## Re-check at 19783a6 (+ assurance 290cc34)

Runs: vitest 341 passed/2 skipped; tsc exit 0; wxt build OK; Playwright CI set 25 passed, 4 skipped (new R10 e2e green); `gh pr checks 94` extension, capture-e2e, ci-ok pass (run 50855371025).

| Gap | Result |
|---|---|
| R10 | Fixed. `notify()` no longer throws: logs ALERT_FAILED, holds an ALERT_FAILED condition (source `notify`, red badge, popup), does not log "notify" as delivered, clears on a later good notification. e2e `F9-R10` covers a sync throw and a rejected promise, the badge, popup and log counts. Code is in `alert-codes.ts`, so the source-scan test covers it. |
| Follow-ups | Logged in `.team/followups.md` (F9 section): S3 major, N3 minor, bench-7 minors, label-page minor. |
| Docs | `docs/capture-notes.md` now covers the F9 codes and badge order. |
| N3 | Migration code present; no dedicated test found (assurance is to re-check on an upgraded profile). Minor, logged, one-time upgrade path; not a block. |

S3 (poison head record, deferred): safe to defer under R1. The failure is loud: SERVICE_UNREACHABLE goes red after 3 failures naming the code, survives dismiss and re-arm (B3-1/B3-2), and only a real upload answer clears it. No capture is lost and the WAV stays in the outbox. What is left is an R9 delivery and load cost (queue blocked, up to 50 MB re-POSTed about every 30 s). It stays a logged major for the leader or user, and must be decided before release.

Assurance (SHIP WITH FOLLOW-UPS, no blocker or major) was run on 5aaf00c, not on 19783a6. Its R10/N3 code was not in that run; the e2e above covers R10.

## Verdict: PASS
