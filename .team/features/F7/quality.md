# F7 done-check: segmentation + clip cut (§4.1)

Branch `team/f7-segment` at 0235563. 2026-12-21. Quality lead.

## Verdict: PASS

Assurance runs in parallel; its integration run (DoD item 5) is pending and is the only open item. Not a block per the leader.

## Tests (run by me)
- `uv run pytest -q tests/unit/segment`: 150 passed. `uv run pytest -q -m "not slow and not mac"`: 867 passed. ruff check and format clean.
- GitHub Actions result not checked from the worktree (local run only).

## Acceptance criteria (§4.1, F7 row, rulings A1-A9, Amendments)
| Criterion | Test |
|---|---|
| T8 region in B within B | test_t8_region_in_b_segment_within_b |
| T9 spans: red REGION_SPANS_TRACKS, clip still cut | test_t9_*, test_prepare_t9_cuts_both_songs_and_plans_one |
| Silence split, A4 gap yellow | test_silence_split, test_region_straddling_a_gap_is_region_has_gap |
| M1 ruling (>1.0 s edge silence or <50% active: yellow REGION_HAS_GAP; <1.0 s active: red CLIP_TOO_SHORT) | test_m1_* (5 tests); re-review edge table at exactly 1.0 s, 1.05 s, 50% |
| Window 120 s centred, shifted at edges | test_window, test_run_shorter_than_max_is_the_whole_run |
| TIMELINE_MISSING, A5 | test_empty_timeline_*, test_single_null_entry_is_missing |
| SILENT_CAPTURE/SILENT_INPUT, A6 | test_peak_recomputed_from_samples_wins, test_silent_input_threshold, test_region_silent_rest_loud_is_silent_capture |
| clip.wav frame-exact | test_cut_is_bit_exact_slice, test_three_tone_cut_has_the_right_tone, h05 |
| CLIP_TOO_SHORT (C8, A8) | test_clip_too_short |

## R1 paths in the test plan traced to passing tests
| R1 | Proven by | Result |
|---|---|---|
| 1 frame offset | test_ring_wrap_absolute_frames_are_rebased, test_wrong_interpretation_would_be_caught, h02; bench §2 wrong-model row | covered |
| 2 boundary missed | test_boundary_strictly_inside_spans, ..._at_in_frame_is_near_not_spanning, test_repeated_id_*, test_a_b_a_*, test_unsorted_duplicates_*, h01 | covered |
| 3 stamp jitter | test_track_boundary_near_within_250ms, test_mark_latency_is_not_applied_again | covered; latency beyond 250 ms is follow-up m3 |
| 4 silence straddle | test_region_straddling_a_gap_*, test_gap_with_a_track_change_*, test_m1_* | covered (m5 grid edge case, minor) |
| 5 silent capture | test_peak_recomputed_*, test_tiny_nonzero_*, test_tab_muted_*, test_region_inside_silence_is_silent_input | covered |
| 6 active_s definition | test_active_s_counts_the_segment_with_the_f4_helper (uses io.active_seconds, io.frame_dbfs) | covered |
| 7 segment within run | h01, test_window | covered |
| 8 clip frame-exact | cut tests, rate/depth/channel matrix, bench §3 sha match | covered |
| 9 TIMELINE_MISSING | test_empty_*, single_null, reserved_kinds_only, single_identified_entry_is_present | covered |
| 10 health plumbing | test_dropouts_and_rate_forwarded_to_health, test_clamped_start_is_yellow | F7 side covered; end to end is integration X05 (assurance) |
| 11 swallowed failure | test_bad_region_raises_never_clamps, test_meta_audio_mismatch_raises, test_unreadable_*, test_truncated_buffer, test_m1_prepare_validates_before_cutting; the only broad `except` clauses re-raise typed errors | covered |
| 12 clip shorter than a beat | test_clip_too_short (<1.0 s red); `clip_len_s` on the plan | covered by the ruling; F5 anchor guard is X06 (assurance) |
| 13 determinism | test_deterministic, test_deterministic_bytes, test_concurrent_cuts | covered |

## Definition of done
| Item | Status |
|---|---|
| 1 acceptance mapped to tests | met (above) |
| 2 unit tests pass | met locally; CI not seen |
| 3 bench recorded | met (bench.md, with the wrong-model proof, sha, headers, timing) |
| 4 peer review | APPROVE at 58f4429, re-review 0235563 |
| 5 assurance | pending (parallel) |
| 6 docs | partial: docs/confidence.md rows exist but texts are stale (m6, deferred to the F12 wiring) |
| 7 no blocker/major; minors logged | met; m3, m4, m5, m6 added to `.team/followups.md` by this check (bench.md alone did not satisfy "logged with an id") |
| 8 traceability | updated (F7 tested) |

## Gaps (none blocking)
- Assurance integration run and X02/X05/X06 cross-feature cases pending.
- m5 edge silence of 1.0-1.1 s can be missed; m6 stale reason texts; m3/m4 residual risks. All in followups.md.
- Silent-error residuals (crossfade, unscraped change) are not closed by F7 and cannot reach "verified" without the golden set.

**PASS**
