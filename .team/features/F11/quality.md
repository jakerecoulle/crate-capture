# F11 quality done-check: golden harness + calibration gate (§4.6)

Date 2026-12-21. Branch `team/f11-golden` @ 1be59b0, draft PR #92. Checked against charter (user decisions: ~100 labelled songs, >=30 gold greens, "calibrating"), wave2-rulings A1-A20 plus the leader's review rulings, implementation.md F11 row and §4.6, and the definition of done.

## Evidence I produced (not taken from summaries)
| Check | Result |
|---|---|
| `CRATE_CI=1 uv run --frozen pytest -q tests/golden` | 150 passed |
| `pytest -q -m "not slow and not mac"` (whole service) | 872 passed, 22 deselected |
| `scripts/ci/test_ci_ok.py` | golden skipped / failed / missing from needs: each fails ci-ok |
| `crate-golden eval` (committed corpus) | G1-G7 PASS, 23 synthetic, 0 gold, PROVISIONAL, exit 0, warning "still needed: 100 labelled, 30 greens per dimension" |
| Mutation run (mutant thresholds vs known_wrong, 34 clips) | exit 1; G1 PASS, G2 FAIL (34), G3 FAIL (CP95 lower > 5%), all 34 wrong-green |
| `gh run view 50839918540` | success on head 1be59b0 (same as branch tip); jobs changes, golden / golden, service, contracts, extension, capture-e2e, device, plist-lint, ci-ok all success; PR 92 rollup matches |
| `BASELINE.sha256` on disk | 34d9350e...; `test_committed_sha_matches_committed_corpus` passes |

## R1 paths traced to tests
| R1 path | Proving test(s) | Status |
|---|---|---|
| Every result has a level (G6) | G6 crafted `key.level="orange"` -> exit 1; null signals -> red ANALYSIS_FAILED | pass |
| Silent-error gate G3 (SER <= 5%, per dimension, >= 30 greens, one-sided CP) | `test_g3_boundaries_when_verified`, `test_g3_provisional`, CP vs scipy | pass |
| Provisional below 100 songs / 30 greens per dimension | `test_verified_needs_100_songs_and_30_greens_per_dimension`, `test_header_only_labels_is_provisional_exit_0`, `test_g4_provisional_below_30_labels` | pass |
| Dedupe keeps worst case | B1 tests (3, incl. labelled clip sorting second) | pass |
| Stamp hashes estimator code + [estimators] + manifest; stale = exit 2 | `test_g1_stale_stamp_is_exit_2_not_a_gate`; `[estimators.key] window_s` change alters hash | pass |
| Committed BASELINE.sha256, mismatch exit 2; removal + re-hash caught | `test_any_corpus_edit_is_baseline_mismatch`, `test_removed_clip_with_rehashed_baseline_fails`, `test_missing_sha_file_is_exit_2`, `test_accept_rewrites_sha_file` | pass |
| New wrong-green / removal needs reasoned `accept` (A8/A9, S1) | `test_g2_removed_clip_fails`, `test_tampered_baseline_with_recomputed_sha_is_exit_2` | pass |
| Gate can fail (mutation) | mutation test + workflow asserts exit == 1, `G3 FAIL`, `G1 PASS` | pass |
| Silver / secondary never gated | evaluate rejects secondary rows in gated file; CI never passes `--secondary` | pass |
| ci-ok fails on skipped golden | `scripts/ci/test_ci_ok.py` (3 cases), `ALWAYS=("golden",)` | pass |
| Gold rows need audio_sha256 (S6) | `test_gold_row_without_audio_sha_rejected` | pass |
| Report sections incl. CP bound, false-alarm, calibration table, accepted exceptions | report tests + determinism/currency test | pass |

## Definition of done
| # | Item | State |
|---|---|---|
| 1 | Acceptance criteria met, each mapped to a test | met (G1-G7 each shown failing, mutation exits non-zero, report sections, provisional printed, silver never counted) |
| 2 | Tests pass local + CI | met (re-run by me; CI green) |
| 3 | Bench recorded | met (bench.md; GiantSteps numbers are local-only secondary evidence) |
| 4 | Peer review | met (APPROVE c6482c6, R1 removal gap fixed in 5711baf) |
| 5 | Assurance | pending, in parallel; not a block per leader |
| 6 | Docs | met (`service/golden/README.md` file schemas, `docs/calibration-report.md`) |
| 7 | No open blocker/major; minors fixed or logged | open blockers/majors: none. Minors NOT yet in `.team/followups.md`: see below |
| 8 | Traceability | updated (R1 tested, R3 designed, R8 tested) |

## Gaps (none blocking)
1. **Log in followups.md before merge (DoD 7), minor.** (a) Threshold proposal A/B (key margin 0.5 or vote 1.0) is the leader's call (A18), and GiantSteps snapshots must be re-extracted (~30 min, local) first because they carry a stale stamp; `cmd_calibrate` should print the stale warning. (b) F17 export must resolve verdicts and supply audio_sha256 (S5). (c) Not built from the test plan: E07, E09, LB10, BM05 (GTZAN). (d) GiantSteps snapshots live outside git (licence unverified). (e) Linux `pinned_stamp()` is confirmed by green CI (golden job passed G1), so close that nit. (f) F5 key-green tuning and real-music BPM (existing major follow-ups) remain open; F11 only measured them.
2. **ci.yml change is four lines, not one (A20).** Needed because `needs` cannot cross workflows. Acceptable; noted.
3. **Skip ceiling:** commit 1be59b0 makes real-model tests skip via a fixture. CI deselects them, so G1 on Linux is proven only by snapshots plus `pinned_stamp()`; real-model snapshot freshness is checked locally or nightly (A13).
4. **BASELINE.sha256 changes need leader sign-off**, enforced by a ci_ok job-summary line, not by branch protection (unavailable on the free plan).

## Verification status
R1 and R3 are **not verified**: 0 gold labels, so the gate reports PROVISIONAL by design. They reach "verified" only when the user's ~100 labelled songs (>= 30 gold greens per dimension) pass G3 in CI.

**PASS**
