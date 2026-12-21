# F7 assurance: segmentation + clip cut

Verdict: **SHIP WITH FOLLOW-UPS** (no blockers, no majors; 5 minors).
Date 2026-12-21. Tested at branch tip 0235563 (peer review APPROVE). `main` (e8e9fba) is already an ancestor of the branch, so the merge is a no-op; run in a throwaway detached worktree, `main` untouched. Test data read-only from `crate-capture-data/giantsteps_key/audio` (mp3 -> 48 kHz s24 stereo, glued into 180 s buffers).

## Existing suites (merged tree)

| Suite | Result |
|---|---|
| Full `uv run pytest` (F0-F5 + F7) | 889 passed, 120 s |
| `tests/unit/segment` (F7) | 150 passed, 1.9 s |

## Cross-feature end to end (`assurance-e2e.py`, real F4 models and F5 scorer)

Chain: `prepare()` (cut + plan) -> `extract_signals(segment, clip_offset_s, health)` -> `score()` -> `contracts.validate("result"/"signals"/"event")`. 233 checks, 230 pass, 3 "fail" (see C2, a harness expectation, not a defect).

| Requirement | Result | Evidence |
|---|---|---|
| Every segment reason code caps and never raises | pass | Green baseline + each of the 9 F7 codes: red codes -> red, yellow codes -> >= yellow, code appears in `system.reasons`. Sweep over 3 non-green baselines x 9 codes: level never lower than baseline. Every real-audio scenario: level >= baseline-without-F7-context and >= F7's own level. |
| Results valid result.v1 | pass | Validated in 36 scenario runs (incl. skip/failure_result path) and signals.v1 |
| Last warp marker == clip.wav length (<= 2 ms) == event.v1 `clip_len_s` | pass | 15 warp-bearing results: max deviation 0.0000 ms; `clip_len_s` taken from `sf.info(clip.wav)`; event.v1 validated 15/15. Non-warp results (CLIP_TOO_SHORT, SILENT) correctly `mode: none`. |
| clip.wav frame-exact | pass | int32 bit-exact vs buffer slice in every scenario; 44.1/48/88.2/96 kHz, s16 mono, float32, 6 channels |
| Determinism | pass | Plan equal and clip bytes equal across two `prepare` calls, every scenario |

Scenarios (real tracks): T8 (segment 100.25-180, no span), T9 (red `REGION_SPANS_TRACKS`, clip still cut, segment in B), ring wrap with absolute frames (`buffer_start_frame` 7.2 M; segment in B, and in A), A-B-A with wrap, silence gap + timeline, region across gap + boundary (red), region inside silence (red, skip), gap with no timeline (`REGION_HAS_GAP` + `TIMELINE_MISSING`), two-song crossfade with no timeline (yellow, not green; drift 0.011, phase_jumps 0: the estimators did NOT catch the second song, only `TIMELINE_MISSING` did, the known residual R1 risk F7-T05), leading silence + `clamped_start`, regions 0.3/0.9/1.0 s, all-zero buffer with `peak 0` (`SILENT_CAPTURE`), region silent in loud buffer, meta `peak 0` over loud audio (not red; note `PEAK_MISMATCH`), `dropped_quanta 3` + `playback_rate 1.25` + missing `buffer_start_frame` (`CAPTURE_DROPOUTS`, `META_INCOMPLETE`, `REGION_CLAMPED` all in result), boundary 0.1 s and exactly at `in_frame` (`TRACK_BOUNDARY_NEAR`, not spans), 140 s region (segment 120 s, clip 140 s).

## Test plan cases beyond the unit suite (`assurance-extra.py`)

| Case | Result | Evidence |
|---|---|---|
| F7-C04/C05 rates, depth, channels preserved | pass | 4 rates, PCM_16 mono, FLOAT, 6 ch: header = buffer, bit-exact |
| F7-C09 bad region never clamped | pass | out>frames, in>=out, in<0: `CutError` |
| F7-E01/E02/E04/E06 | pass | garbage, missing, truncated, frames or rate mismatch, negative `buffer_start_frame`, float frame: typed errors, no default segment |
| F7-C11 existing different clip.wav | pass | replaced with a WARNING |
| F7-L02 clip < 1 s | pass | 0.99 s -> red `CLIP_TOO_SHORT`, no warp; 1.0 s -> ok |
| F7-C13 / S12 perf | pass | cut of 50 s from 180 s 96 kHz stereo s24: 0.20 s, RSS +10 MB; full `prepare` 0.32 s |
| F7-X01 real F3 capture, X07 Live load, C10 kill mid-cut, D03 BLAS threads | not run | needs F3 artifact / Live / fault injection; unit tests cover atomic write |

## Concerns

| # | Sev | Failure scenario | Evidence | Owner |
|---|---|---|---|---|
| C1 | Minor | `BUFFER_UNREADABLE` is not on main (no occurrence in any branch or commit). F7 raises typed `UnsupportedAudio`/`SegmentError`/`CutError`; nothing maps them to a reason code yet | `git grep BUFFER_UNREADABLE main` empty; garbage/truncated WAV errors above | leader: confirm which branch carries it; F12 maps F7 errors |
| C2 | Minor | On the skip path F12 would call `failure_result(one red code)`; `SILENT_INPUT` (plan has it, not a caller code) is dropped from `system.reasons` while `SILENT_CAPTURE`/`CLIP_TOO_SHORT` stay. Result still red | 3 harness mismatches (s4c, s8a, s8b) | F12 (compose reasons) / F5 |
| C3 | Minor | First timeline entry after frame 0 (track starts after silent lead-in) counts as a boundary: region 10-40 over 10 s silence + music is red `REGION_SPANS_TRACKS` (one track only). Conservative, over-red | scenario s6 | F7, or accept |
| C4 | Minor | Registry/docs say `CLIP_TOO_SHORT` = "region under 1.0 s"; F7 also raises it when the region has < 1.0 s active audio (a 1.0 s region at a quiet track start) | s7c; `rules.py:168`, `docs/confidence.md:96` | F5 docs |
| C5 | Minor | `PEAK_MISMATCH` (meta says peak 0, samples loud) is only a plan note; not in result or any log the user sees. Level stays correct (samples win) | s8c | F7/F12 |

Residual R1 risk (accepted in the plan, F21): missing timeline + two songs with no silence is yellow only; the estimators did not catch the crossfade here.
