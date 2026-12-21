# F6 quality done-check: service core, event log, stub pipeline

Branch `team/f6-service-core` @ 9023f9c. Date 2026-12-21.

## Tests (run by quality, not taken from summaries)
`cd service && CRATE_CI=1 uv run --frozen pytest -q -m "not slow and not mac"` -> **1008 passed**, 22 deselected, 78 s.
Includes the 7 real-subprocess SIGKILL/SIGTERM tests (`tests/integration/events/test_f6_chaos.py`: C01, C03, C04, C05, E24/C07, C08, A01). No failures, no skips.

## Rulings check
| Ruling | Evidence | OK |
|---|---|---|
| Sticky lease | `test_e15_sticky_lease...`, `test_e16_lease_expiry`, `test_two_live_devices_race_20_captures_exactly_20_inserts` | yes |
| BUFFER_UNREADABLE red, queue never blocks | `test_b1_unreadable_buffer_goes_red_and_queue_moves_on`, `test_b1_final_failure_never_reads_audio`; code is registered in `scoring/rules.py:169` | yes |
| /ready degraded when stuck > 60 s | `test_b1_ready_degraded_while_a_capture_is_stuck` | yes |
| SILENT_CAPTURE at ingest | `test_s1_ingest_reasons_are_set_at_ingest`, `test_s06_silent_capture_is_red_silent` | yes |
| library_root in /health | `test_a04_a10_health` (implemented per review; leader item) | yes |
| A4/A5/A6/A7/A9/A10/A11 | E09, E18, G09/N-tests, G07/G08, O06, `test_n6_ready_carries_warnings`, UPPER_SNAKE test A05 | yes |

## R1 paths (test-plan table) -> passing test
| R1 path | Test(s) | Status |
|---|---|---|
| R1-1, R1-2 stub never non-red / green | `test_s01_s03_stub_result_shape`, `test_s02_result_without_level_never_stored` | covered |
| R1-3 capture.level == result.level | `test_core.py:170` (S04 asserted in an e2e flow) plus `store/captures.py` derives the row level from the blob; no dedicated per-transition/hypothesis test | covered, thin (G1) |
| R1-4 needs_review count | `test_n01_n02_n04_n05_status_counts_and_needs_review`, `test_n05_received_not_counted`, dismiss test `test_reads.py:135` | covered |
| R1-5 alert stub not silent | `test_s05_stub_alert_logs_warning_and_records`, `test_s3_alert_failed_is_one_row_with_a_count` | covered |
| R1-6 failed ack -> red INSERT_FAILED + alert | `test_e20_e21_failed_ack_is_red_and_alerted` | covered |
| R1-7 inboxed still counted/listed | `test_e13_e14_first_start_offline_then_inboxed`, N04 | covered |
| R1-8 SILENT_CAPTURE | `test_s06_...`, `test_s1_...` | covered |
| R1-9 capture_health stored verbatim | `test_p12_capture_health_and_samplette_persisted_verbatim` | covered |
| R1-10, R1-11 cursor never passes unacked insert; review.changed | `test_e07_e08_out_of_order_acks`, `test_e09_...`, `test_e26_weird_after_never_skips_unacked`, `test_h02_cursor_monotonic_random_acks` | covered |
| R1-12 202 only after fsync/commit; dup with other bytes | `test_p05_p06...`, `test_p07...`, `test_p08_durability_order`, `test_p04...`, C04 (SIGKILL) | covered |
| R1-13 orphan after crash | `test_c03_kill_between_rename_and_commit_retry_succeeds`, `test_p25_orphan_file...` | covered (SIGKILL run) |
| R1-14 CAS | `test_m01_m02_every_edge`, `test_m03_cas_race_exactly_one_wins`, `test_m04_single_state_writer` | covered |
| R1-15 errors not swallowed | `test_l01_...`, `test_n06_n07_last_errors_and_audit` | covered |
| R1-16 stub visible in /ready | `test_a04_a10_health`, `test_n6_ready_carries_warnings` | covered |
| R1-17 origin/host | `test_o01_o02`, `test_o03_o04_o08`, `test_o06_*`, `test_n3_cross_site_event_polls_refused` | covered |
| R1-18 stale/offline classification | `test_e11`, `test_e12*`, `test_e13_e14`, `test_offline_survives_restart` | covered |

## Definition of done
| Item | Result |
|---|---|
| 1 Acceptance criteria -> tests | Met (see tables) |
| 2 Tests pass | 1008 passed, run here. CI on GitHub: not re-checked by quality (leader gate) |
| 3 Bench recorded | `bench.md` + `bench_f6.py`: 10 rounds of SIGKILL, 0 acked-but-lost |
| 4 Peer review | APPROVE R2 @ 9023f9c; R1 blocker B1 fixed and re-probed |
| 5 Assurance plan passed | Plan exists; run is in parallel and not a block here |
| 6 Docs | `docs/contract.md` and `docs/capture-notes.md` cover the API. No service README/setup: owned by F15 (accepted) |
| 7 Blocker/major | None open |
| 8 Traceability | See below |

## Gaps (none blocking)
- G1 (minor): S04 has no dedicated per-transition or hypothesis check. Only an e2e assertion plus a single derivation point in `store/captures.py`. The F0 follow-up asked for a serializer test; keep it open for F12.
- G2 (minor): test-plan H01 (random interleaving hypothesis) and C06 (rollback between result write and event append) have no named test. Atomicity is covered by the single-txn design plus M05/M06 and `test_e24_c07`.
- G3 (minor): cross-feature X01-X06 (real F3 wav, F8 against live F6, F7 cut) are integration-time items for assurance and F12.
- G4 (minor, existing followup): lease release on clean shutdown; N2 (lease handover duplicate window) must be handled in F8.
- G5: the stub's `SILENT_CAPTURE`/`ingest_reasons` contract must be kept by F12; contract test exists.

## Traceability (F6 contribution)
R1 carrier paths, R2 (whole buffer persisted, byte-identical), R4 (events), R9 (persist-before-ack, restart recovery, cursor): **tested** at F6 level. None reach "verified" (needs Live, real analysis, user labels).

## Verdict: **PASS**
