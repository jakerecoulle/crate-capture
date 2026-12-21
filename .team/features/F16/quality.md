# F16 quality done-check: sync folder (R6), PR #101 @ 4937b2d

Checker: quality. Date 2026-12-21. Ran myself: `uv run --frozen pytest -q tests/unit/sync tests/unit/scoring/test_rules_table.py` = 212 passed (21 s). `gh pr checks 101`: ci-ok, service, golden, changes all pass; other jobs skipped (path filters).

## Acceptance criteria -> proof

| Criterion (implementation.md F16 + rulings A1-A10 + leader additions) | Test | Result |
|---|---|---|
| Copies to `sync_dir/YYYY/MM/<id>/`, sha equal, same layout as library | test_s01_s02_copies_every_file_same_layout_and_sha, test_s09_layout_is_validated | met |
| tmp + rename + sha; hash while copying, re-read dest (A9) | test_s03_s05_s57_fault_leaves_no_file_no_tmp_not_synced, test_s04_buffer_must_match_recorded_sha, test_s06 | met |
| A1 order, meta.json last | test_s42_order_meta_json_last_and_s40_hidden_tmp | met |
| Retries every 5 min (A10 `sync_retry_s`) | test_s51_retry_once_per_interval, test_retry_floor_is_one_second, test_s83_sync_retry_s_config | met |
| Folder absent for 20 captures: nothing copied, root never created (A4) | test_s10_s13_invalid_root_never_created, test_s50_outage_then_recovery_twenty_captures | met |
| Folder appears: all copied, checksums match | test_s50_outage_then_recovery_twenty_captures; bench section 3 (20 of 20, 80 files sha equal) | met |
| Never writes into the library / never deletes user files | test_s30_s31_library_never_written_even_read_only, test_s41 (only our tmp pattern swept, conflict copies kept), test_s16_overlapping_library_rejected | met |
| Insert latency within 5% with folder absent | bench.md (n=60/mode, two runs: median +3.8% / -5.4%, noise, sign flips; quiet-pipeline wait); test_s21_s22_hung_copy_never_blocks_delivery_or_health, test_s23_enqueue_is_constant_time_and_never_raises | met (bench, not a CI gate; see C2) |
| A2 configure from after_delivery; 1 app.py line | test_s01_worker_syncs_after_delivery_and_s64_no_warning, diff (app.py +2, second line leader-allowed) | met |
| A5 no re-copy on sync_dir change | test_s19_changed_sync_dir_does_not_recopy | met |
| A6 SOURCE_MISSING: not synced, stops after 3 passes, stays in backlog | test_s33_source_missing_gives_up_after_three_passes | met |
| A8 codes in registry, info level, coalesced in last_errors | test_a8_codes_registered_info, test_s60_errors_coalesced_and_in_status, test_rules_table | met |
| Leader: backlog drains at startup | test_s52_restart_drains_backlog_without_new_delivery, test_s52_restart_scan_picks_up_old_unsynced | met |
| Leader: symlink below sync_dir refused, symlinked root allowed | test_s1_symlink_below_root_refused[0-2], test_s1_symlinked_root_allowed | met |
| Leader: unwritable root gives one SYNC_DIR_INVALID | test_s14_unwritable_root (1 attempt, 1 error row per pass) | met |
| Interface kept, /status.sync_backlog honest | test_s81_interface_kept, X01 (F6 tests pass) | met |

## R1-style visibility (failure is never silent)

- Every failure path records a coalesced `errors` row (SYNC_FAILED / SYNC_DIR_INVALID / SYNC_SOURCE_MISSING, info level) shown in `/status.last_errors`, plus WARNING log at most hourly; `/status.sync_backlog` stays > 0 for unsynced captures (test_s60, test_s63 via backlog tests). Info level and no notification is the explicit A8 ruling (R6 is low priority), not a drop.
- `synced_at` is set only after every file is replaced and verified (S04/S05/S07 tests). No false "synced".
- `doctor` does not exist yet (F15); sync visibility there is a follow-up, status covers it today.

## Safety

- Never writes outside sync_dir: ids and YYYY/MM regex-validated; symlinks below root refused (review S1, fixed and tested); tmp opened O_EXCL.
- Never deletes user files: only our `.<name>.<pid>.<hex>.tmp` pattern inside `<id>/`; conflict copies kept (test_s41); corrupt source never replaces a good destination.
- Library snapshot identical before/after, also read-only (S30/S31).

## Definition of done

| Item | Status |
|---|---|
| Acceptance criteria | met |
| Unit tests pass | yes (53 sync tests; 1402 total per review; CI green) |
| Bench recorded | yes, `.team/features/F16/bench.md` |
| Peer review | APPROVE, S1/S2 fixed in 359a1d9 |
| Assurance plan passed | test-plan.md exists; assurance integration run is the leader's separate gate |
| Docs | `docs/confidence.md` registry rows added; no user doc for configuring sync_dir yet (C1) |
| Blocker/major concerns | none open |

## Concerns (none blocking)

- C1 (minor) Add a README/setup line for `sync_dir`, `sync_retry_s`, and the unmounted-mount-point limit.
- C2 (minor) Latency 5% is bench-only (noisy, p95 +-20%); CI proves only non-blocking behaviour (S21/S22/S23). Bench predates the S1/S2 and startup-drain commits; those touch error paths and startup only.
- C3 (minor) Bench was run before the two last commits and not rerun.

## Follow-ups to log in `.team/followups.md` (release check will look for these)

- (minor) F16 SYNC_STALE warning for backlog > 24 h (needs health.py; S61), and surfacing sync errors in `doctor` (F15).
- (minor) F16 `--resync` (A5) and re-copy of a deleted destination (A7).
- (minor) F16 unmounted-volume empty mount point is undetected (A4, S15).
- (minor) F16 review nits N1-N7 (scan backoff on OperationalError, ctx replace join, case-insensitive overlap check on APFS, fake-clock for quiet wait, backlog counts in-flight captures); untested: S27 (500 backlog), S44, S62.
- (minor) m9 F16 sync file list and outbox cap (already logged).
- (minor) Manual local check with real iCloud / Google Drive folders (S26, S15) in F20.

## Traceability

R6: status moves to **tested** (CI-proven with temp dirs). **Verified** needs the F20 manual run on a real cloud folder.

## Verdict: **PASS**
