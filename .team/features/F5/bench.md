# F5 bench

Branch `team/f5-scoring`. Machine: the user's Mac (arm64), Python 3.12 via uv. 2026-12-21.

## Commands

```bash
cd service
uv run --frozen pytest -q tests/unit/scoring            # 340 passed, ~10 s (hypothesis 400 examples x 9 properties)
uv run --frozen pytest -q -m "not slow and not mac"     # 503 passed (whole service suite, main merged)
uv run --frozen ruff check . && uv run --frozen ruff format --check .   # clean
uv run --frozen python ../.team/features/F5/bench_f5.py 10000 7          # uniform random signals
uv run --frozen python ../.team/features/F5/bench_f5.py 10000 11 near    # near-green (realistic) signals
```

`bench_f5.py` scores N generated `signals/1` dicts plus the contract example signals, validates every result
against `result.v1.json`, and compares "clip is green" with an independent oracle written from spec §4.4.

## Results

| Run | N | Schema-invalid results | Oracle mismatches | green / yellow / red | Median per call (with signals validation) | p99 | Without validation |
|---|---|---|---|---|---|---|---|
| uniform random | 10 002 | **0** | **0** | 1 / 2 691 / 7 310 | 0.60 ms | 1.38 ms | 0.115 ms |
| near-green | 10 002 | **0** | **0** | 1 939 / 5 171 / 2 892 | 0.43 ms | 0.99 ms | 0.057 ms |

- Scoring is negligible next to analysis (warm extraction ≤ 10 s). jsonschema validation of the input is ~90 % of
  the cost; it stays on by default (bad signals raise `SignalsError`, never a silent default).
- 30 of the 39 registry codes appear in the random run; the rest are caller-only system codes
  (`ANALYSIS_FAILED`, `INSERT_FAILED`, …) or the M4 corner cases, all covered by table rows.
- DRIFT_SEVERE with 10 000 beats: < 1 s (test `x07`).

## Acceptance criteria (§6 F5)

| AC | Evidence |
|---|---|
| One table case per reason code and per fusion branch | `test_rules_table.py` (95 rows), `test_fusion.py`; `test_g01` asserts every registry code has a row |
| T1–T3, T5–T7, T10–T12 pass | `test_fusion.py::test_T*`, `test_properties.py::test_v11/v12`; T3 reproduces the F0 example `result.t3-yellow-octave.json` |
| T17–T19 (amendments) | `test_T17_*`, `test_T18_*`, `test_T19_*` |
| 85/170/85 octave case, relative key at margin 0.12 | `test_T1_*` (never green even with perfect confidence), `test_T2_*` |
| Marker math within 1 ms | `test_warp.py` (S2 fixtures 120/0.25 and 93/0.5; tempo invariant over 70–190 BPM, m ∈ {½,1,2}) |
| Live tail rule (leader, Live 12.4.16) | last marker at the end of `clip.wav` in every result: `test_w03_w13_*`, `test_tail_rule_on_scored_results`, property `v12` |
| Audit deterministic, 20 % ± 5 % over 1000 ids | `test_a04`, `test_a09` (ids in one millisecond) |
| Every result valid against `result.v1.json` | every test result goes through `scoring_build.run`, which validates; bench: 0 invalid in 20 004 |
| Reason registry in `docs/confidence.md` | `test_g03` (docs == code registry), `test_every_emitted_code_is_in_docs` (AST scan) |

## Re-run after review fixes (B1, M1, M2) and OCTAVE_AMBIGUOUS (2026-12-21)

The numbers above are from the re-run. The oracle now also requires a warp (anchor ≥ 1 ms before the clip end)
and a fused tempo outside [70, 95]. The near-green green share fell from 24 % to 19 % because the 70–95 BPM
band is now capped at yellow.
