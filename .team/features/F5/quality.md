# F5 quality done-check: pure scoring (fusion, levels, names, warp, audit)

Branch `team/f5-scoring` at 328b04e. Date 2026-12-21. Checked against implementation.md F5 row, §4.3-4.5, the Amendments,
the Wave 1 clarifications, and the charter log (F5 interpretations, F5 rulings, USER decision A).

## Tests re-run by quality (not trusted from summaries)
- `uv run --frozen pytest -q -m "not slow and not mac"` in `service/`: **516 passed**, 1 deselected.
- `ruff check` clean; `ruff format --check` clean (22 files).
- Targeted R1 subset (T10, v11, tail rule, INVALID_SIGNALS, octave band, WARP_UNAVAILABLE): 38 passed.
- GitHub Actions: not run by me (branch-level CI is confirmed by the leader at merge; see Gaps).

## R1 rule to test trace

| R1 rule | Proving tests (tests/unit/scoring/) | Result |
|---|---|---|
| Green only when ALL conditions hold | `test_properties.py::test_v24_green_iff_oracle` (independent oracle from §4.4); `test_rules_table.py` (95 rows, one per code, boundary pairs); `test_registry::test_g01` | proven |
| Octave or relative relation never green | `test_fusion::test_T1_*`, `test_T2_*`, `test_T6_*` (any margin); `test_properties::test_v17_octave_and_relative_never_green` | proven |
| Metadata never raises a level | `test_properties::test_v11_metadata_never_makes_green` (T11 as clarified by M4); `test_v22`, `test_v23` | proven |
| Audio < 30 s capped at yellow | `test_fusion::test_T10_29_9_seconds_never_green`; table rows Y01 29.9 / 29.99 (BPM) and key AUDIO_SHORT | proven |
| Downbeat doubt caps clip at yellow | `test_fusion::test_T7_static_harmony_*`; table D02-D04 rows | proven |
| Calibrating badge and 1-in-5 audit | `test_naming_audit.py::test_a01_truth_table` (level x calibrating x id), `test_a02_a07_audit_in_results`, `test_a04_share_over_1000_ids` (20% +/- 5%), `test_a09` (same-millisecond ids) | proven |
| >= 1 reason for yellow or red | `test_properties::test_v16_reasons_consistent_with_levels` | proven |
| Warp none is red | table B1 rows (anchor at/past end, one-shot), `test_fusion` L64, property at `test_properties` L195; user-ruled `WARP_UNAVAILABLE` | proven |
| Non-finite input is red | `test_m1_non_finite_anywhere_*` (hypothesis, validate on and off), `test_m1_every_numeric_field_of_the_baseline`, `test_m1_non_finite_context_*` (clip_len_s, segment) | proven |
| Octave band (USER decision A) | `test_fusion` OCTAVE_AMBIGUOUS rows incl. "meta does not lift the cap"; `test_octave_band_sweep_shown_number_never_green` (value, warp, shown number); `test_octave_band_rounding_edges`; `test_octave_band_bt_94_meta_95_8_is_not_green` | proven |
| Last warp marker at the file end | `test_warp::test_w03_w13_tail_rule_and_tempo_invariant`, `test_tail_rule_on_scored_results`, property v12; marker math within 1 ms | proven |
| Name BPM == warp BPM; non-green name has `?` (T12) | `test_properties::test_v12_*` | proven |

Other AC: T1-T3, T5-T7, T10-T12, T17-T19 present; every result validated against `result.v1.json`; `docs/confidence.md` registry equals code registry (`test_g03`, AST scan). Bench (`bench.md`): 20 004 results, 0 schema-invalid, 0 oracle mismatches.

## Definition of done

| Item | Status |
|---|---|
| 1 Acceptance criteria mapped to tests | met (above) |
| 2 Unit tests pass | met locally (516); GitHub Actions run to be confirmed on the PR |
| 3 Bench recorded | met (`bench.md`, command, date, output) |
| 4 Peer review approved | met (APPROVE after 3 rounds, 328b04e; B1, M1, M2, RB1, RM1, RM2 all fixed and re-tested) |
| 5 Assurance plan passed | pending (running in parallel; not a block for this check) |
| 6 Docs | met (`docs/confidence.md`); no install/run change, README unaffected |
| 7 No open blocker or major | met; open minors rm1, rm3 logged in `.team/followups.md` by this check |
| 8 Traceability | R1 and R3 (fusion, levels): `tested` for the scoring portion. R4 name/warp math: `tested`. None may be `verified` (needs user-labeled golden set; Live readback by F2/F20) |
| R1 gate | silent-error rate and mutation test belong to F11; F5 supplies the levels. Synthetic-only evidence stays `tested` |

## Scope and charter checks
- Interpretations accepted by the leader are implemented as logged (4% tolerance only for M4/EST_DISAGREE; ESTIMATOR_CONFLICT red unless metadata agrees with A; per-dimension `?`).
- No scope creep found; no charter item dropped.
- Known limitation, by decision: the band 70-95 BPM makes about 5 of every 24 BPM values yellow, so green share falls (near-green bench 24% to 19%). Accepted by the user (A); retune in F11.

## Gaps (none blocking)
- rm1 and rm3 cosmetic naming nits (logged).
- CI run on the PR not yet observed.
- Assurance report pending.

**PASS**
