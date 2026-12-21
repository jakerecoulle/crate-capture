# F11 plan: golden harness + gate

Branch `team/f11-golden`. Spec §4.6, §6 F11, M3, m1, m8, wave-2 rulings A1–A20.

## Files
| File | Role |
|---|---|
| `service/src/crate_capture/golden/snapshot.py` | `snapshot/1` rows: read/write (atomic, sorted), history by stamp (A19), `pinned_stamp()` (no weights, no torch), local extraction (refused under `CRATE_CI=1`), GiantSteps/synthetic iterators |
| `golden/labels.py` | strict `labels.csv` / `silver.csv` / `baseline.json` (self-sha, A10) readers |
| `golden/eval.py` | `evaluate(snaps, labels, baseline, th, pinned=...) -> Evaluation`: production `scoring.score`, wrongness (A3–A7, A16), gates G1–G7, Clopper–Pearson one-sided (A17) |
| `golden/report.py` | deterministic markdown from the same `Evaluation` |
| `golden/calibrate.py` | knob sweep on labelled dataset snapshots, hash split tune/held-out; proposes, never writes thresholds |
| `golden/extract.py`, `golden/cli.py` | `crate-golden snapshot | eval | report | accept | calibrate`; exit 0/1/2 |
| `service/golden/{snapshots.jsonl,labels.csv,silver.csv,baseline.json,README.md}` | committed corpus (synthetic now, gold from F17) |
| `service/tests/golden/**` | crafted signals, mutant thresholds, known_wrong corpus + generator, tests |
| `.github/workflows/golden.yml` + `ci.yml` (`golden` job in `ci-ok` needs, A20) | CI |
| `thresholds.toml` `[estimators.*]` + F5 loader + F4 params (A18) | F4/F5 key follow-up |
| `docs/calibration-report.md` | committed report (incl. GiantSteps section + proposal) |

## Data flow
snapshots.jsonl → select pinned-stamp row per clip → `score()` (or `failure_result(ANALYSIS_FAILED)` for null signals) → judge vs labels.csv (gold) / inline truth (synthetic, secondary) → gates → stdout lines + `--json` + report.

## Decisions (A13 etc.)
- G5 runs on committed synthetic snapshots (extracted locally with real models); CI never extracts.
- Pinned stamp = installed code (package versions, S-KEY commit, manifest sha, segmenter constant); baseline.json must carry the same stamp.
- File snapshots assume a clean capture health (`timeline_present=true`) so files are not capped by `TIMELINE_MISSING`.
- Secondary (GiantSteps) snapshots stay outside git (`~/Dev/crate-capture-data/snapshots/`): 600 rows of derived features from a dataset whose licence is unverified.
- `golden` added to ci-ok needs; that needs a 3-line `golden:` job calling the reusable workflow (needs cannot reference another workflow).

## Tests
G1–G7 pass/fail on crafted input; BPM/key boundary tables; label parsing hazards; exit codes; mutation (mutant loads strictly, all known_wrong green under mutant and none under production, exit 1 with G3 FAIL); report sections/determinism; accept refusal; import graph (no torch/essentia/skey); CP vs scipy.

## Bench
Synthetic snapshots (23) via F4 fixtures; GiantSteps Key 600 previews through F4 → `report --secondary --calibrate`; workflow timing locally (actionlint + same commands).
