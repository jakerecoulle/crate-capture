# F11 test plan: golden harness + gate

Written from the spec (§4.6 gate G1..G6, mutation test, report; §6 F11; Amendments M3/m1/m8; Wave 1 F4 clarification on CI never loading S-KEY weights; charter decisions of 2026-12-20/21 on "wrong", gold vs silver, calibrating; followups on GiantSteps key tuning, BPM on real music, octave band retune) before F11 code. Author: assurance. Date 2026-12-21.
F11 is the instrument that decides whether R1 is "verified". A gate that cannot fail, fails for the wrong reason, or counts the wrong things is worse than no gate, so every case below is judged on one question: **can this gate go green when the system is wrong?**

Legend. Auto: **T** = pytest on the harness with crafted snapshots/labels (no audio, no models), **H** = hypothesis, **W** = workflow run (act or a throwaway PR on GitHub; actionlint for static), **S** = scripted by assurance (independent oracle), **X** = cross-feature, **M** = manual / Mac.
Priority: **P0** = the gate can pass wrongly or fail silently, **P1** = correctness of reporting, **P2** = polish.
Independent oracle: assurance writes `oracle.py` (about 60 lines, no import from `crate_capture.golden`) that computes SER/G1..G6 from the same `labels.csv`/`snapshots.jsonl` and compares to the harness on random corpora (F11-V*).
CLI under test: `crate-golden snapshot | eval | report | accept | export | calibrate` (entry point already in `pyproject.toml`).

## R1. Paths where a wrong answer could come out green, or a failure could go silent

| # | Path | Case |
|---|---|---|
| R1-1 | **Gate exits 0 when it did not evaluate** (empty snapshots, zero labels, crash swallowed, `try/except` around eval, `|| true` in the workflow, step `continue-on-error`) | F11-E01..E08, W01..W06 |
| R1-2 | **Mutation test passes for the wrong reason**: non-zero exit caused by a missing file or import error, not by G2/G3. Or the mutant file does not actually make everything green, or `known_wrong.jsonl` has fewer than 30 greens so G3 cannot fire | F11-MT01..MT08 |
| R1-3 | **SER denominator inflated or numerator deflated**: counts silver or dataset rows as gold; counts unlabeled clips as green-and-right; skips/unlabeled dimensions treated as correct; the same clip counted twice (duplicate label rows); a clip with only a BPM label counted as proving the key | F11-D01..D12 |
| R1-4 | **"Wrong" defined loosely**: octave error counted right; relative key counted right; enharmonic spelling counted wrong (the opposite error hides nothing but breaks trust); tolerance boundary 2.0% off by one; value vs `warp_bpm` (the tempo Live actually plays) | F11-W*, F11-BP01..BP14, KY01..KY10 |
| R1-5 | **Verdict-only labels** (`correct`, `double`, `relative`) interpreted against a re-scored result rather than the result the user saw: after thresholds or analyzer change the label's meaning flips | F11-LB01..LB06 |
| R1-6 | **Rescoring drift**: the gate scores snapshots with a copy of the scorer or a test thresholds file, not the production `score()` and `thresholds.toml` that ship | F11-RS01..RS06 |
| R1-7 | **G1 stamp check bypassed** (partial stamp, missing key, mixed stamps, stamp read from the wrong place), so signals from a different model version are scored as if current | F11-G1-01..G1-08 |
| R1-8 | **G2 baseline hides new wrong-greens**: new clips absent from baseline, removed clips, `accept` bakes wrong-greens in without a loud diff, baseline edited by hand | F11-G2-01..G2-10 |
| R1-9 | **G3 provisional passes read as proof**: below 30 gold greens the gate returns 0 and prints PASS; `calibrated=true` committed with < 30 (m1) | F11-G3-01..G3-10 |
| R1-10 | **G4 vacuous pass**: a system that never says green has SER 0; green fraction guard must fire at >= 30 gold labels | F11-G4-01..G4-05 |
| R1-11 | **G5 synthetic gate skipped in CI** because models/weights cannot load (S-KEY non-commercial, `CRATE_CI=1` per followup) so the job silently falls back to nothing | F11-G5-01..G5-07 |
| R1-12 | **G6 missed**: level null, wrong case, missing on a sub-block (bpm/key/downbeat/system/clip), or only top-level checked | F11-G6-01..G6-08 |
| R1-13 | **Labels leak or rot**: orphan labels (clip gone), orphan snapshots, duplicate conflicting labels, unknown `source` counted as gold, CSV parsing (BOM, quotes, CRLF, commas in titles) | F11-LB* |
| R1-14 | **Silver/datasets gate-counted**: Samplette/Discogs values or GiantSteps/GTZAN annotations influence SER or exit code | F11-SV01..SV08 |
| R1-15 | **Report lies**: provisional line absent, Clopper-Pearson wrong, per-class counts not summing, false-alarm rate denominator wrong, report timestamps cause noisy diffs, report generated from different data than the gate | F11-RP01..RP14 |
| R1-16 | **Workflow does not run when it should** (path filters miss `thresholds.toml`, scorer, snapshots) or does not block merge (not part of `ci-ok`); cached snapshots stale | F11-W01..W08 |
| R1-17 | **Regression gates M3** (BPM/key accuracy drop > 2 points) computed on a different set than SER, or baseline accuracy overwritten by `accept` after a drop | F11-RG01..RG08 |
| R1-18 | **Tuning overfits or flips the gate** (key thresholds retuned on GiantSteps then evaluated on the same set; threshold edits without version bump so stamps/baselines silently mismatch) | F11-TU01..TU08 |
| R1-19 | **Non-determinism** (set ordering, float formatting, dict order): flaky gate, or two machines disagree on pass/fail | F11-DT01..DT06 |

## Acceptance criteria mapped to cases

| AC (§6 F11) | Cases |
|---|---|
| G1..G6 each shown failing on a crafted input | F11-G1-*, G2-*, G3-*, G4-*, G5-*, G6-* |
| The mutation test exits non-zero | F11-MT01..MT08 |
| The report has every section in §4.6 | F11-RP01..RP14 |
| "provisional" printed below 30 gold greens | F11-RP02, G3-01..G3-04 |
| Silver never counted | F11-SV01..SV08 |
| Amendment M3 two regression gates, golden.yml on every PR in under 2 minutes | F11-RG*, W* |
| m1: `calibrated=true` with < 30 gold greens fails G3 | F11-G3-06 |
| Followups: key thresholds tuned so wrong-green <= 5% on GiantSteps; BPM on real music measured; octave band retune | F11-TU*, F11-BM* |

## Shared fixtures

- `corpus(n_green_right, n_green_wrong, n_yellow, n_red, source="user")` builds snapshots + labels with controlled outcomes via hand-built `signals/1` that the **real scorer** turns into the intended level (golden-set fixtures verified once by an assertion that each intended level really comes out).
- Gold sources: `user`, `audit`, `review`, `label_page` (§4.6). Silver: Samplette/Discogs. Dataset (secondary): GiantSteps/GTZAN. Unknown: anything else.
- Thresholds: the production `thresholds.toml` from the package (hash recorded), plus `mutant_thresholds.toml`.
- **Ambiguity** A1: the on-disk schemas of `labels.csv`, `silver.csv`, `snapshots.jsonl`, `baseline.json` are not specified in the design. Cases below assume (and the author's bench must document): `labels.csv` columns `clip_id, source, bpm_true, key_true, downbeat_ok, labeled_at`; `snapshots.jsonl` one object per clip with `clip_id, stamp{beat_this,skey,essentia,segmenter,signals_schema}, signals, meta, timeline`; `baseline.json` per-clip `{level, bpm_value, warp_bpm, key_value, wrong}` plus aggregate accuracies and the pinned stamp.

## E. Exit codes and evaluation integrity (R1-1)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-E01 | `eval` on an empty `snapshots.jsonl` | Non-zero with a message (nothing evaluated) or an explicit "0 clips: provisional" with exit code policy documented. **Ambiguity** A2: today an empty set cannot pass CI as "green" | T | P0 |
| F11-E02 | `labels.csv` missing/unreadable/header-only | Defined: with synthetic fixtures G5 still runs; G3/G4 report "no gold labels: provisional"; never an exception swallowed | T | P0 |
| F11-E03 | Exit codes are distinct: 0 pass, 1 gate failure (which gates in stderr and in the report), 2 usage/IO/crash. A crash is never 1-and-explained as a gate | Pass | T | P0 |
| F11-E04 | Exception injected inside scoring one clip | Gate fails (exit 2) naming the clip; not skipped | T | P0 |
| F11-E05 | A clip whose snapshot has `signals: null` (analysis failed) | Scored as the red `ANALYSIS_FAILED` result in the clip count; counted in "flagged"; never dropped | T | P0 |
| F11-E06 | Number of clips scored == number of snapshots, asserted and printed (`scored n/n`) | Mismatch -> exit 2 | T | P0 |
| F11-E07 | `eval --gate G3` selects a subset only when asked; default is all of G1..G6; `--skip` options do not exist or are logged loudly and rejected in CI (`CI=true`) | Pass | T | P0 |
| F11-E08 | Output summary line per gate: `G1 PASS`, `G3 FAIL (SER 12.0% on 33 gold greens)`; machine-readable `--json` | Both consistent | T | P1 |
| F11-E09 | KeyboardInterrupt/SIGTERM mid-eval: non-zero, no partial report written as final | Pass | T | P1 |
| F11-E10 | The eval does not import torch/essentia/S-KEY (CI never loads weights): import graph check | Pass | S | P0 |

## SC. Scoring from snapshots (R1-6)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-RS01 | `eval` calls `crate_capture.scoring.score` (same function the service pipeline calls); monkeypatch it to raise and the gate fails | Pass | T | P0 |
| F11-RS02 | Default thresholds path == the packaged `thresholds.toml`; sha256 printed in the report header; a `--thresholds` override is shown in the header as `OVERRIDE` | Pass | T | P0 |
| F11-RS03 | Change one threshold in `thresholds.toml` (e.g. `drift_max` x2): the same snapshots give a different level set and the gate result follows (a stale cached score is not used) | Pass | T | P0 |
| F11-RS04 | Result stamp: `analyzer_version.thresholds` printed equals file `version`; `calibrated` flag is taken from the file | Pass | T | P1 |
| F11-RS05 | Re-score of a snapshot reproduces the stored result in `baseline.json` byte-for-byte for the unchanged thresholds | Pass | T | P0 |
| F11-RS06 | Metadata (`t_meta`, `k_meta`) comes from the snapshot's signals, not re-read from silver or labels (leak check): remove silver and labels, scores unchanged | Pass | T | P0 |

## BP. BPM correctness oracle (R1-4)

Label = `bpm_true`. Wrong iff `|value/true - 1| > 0.02`.

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-BP01 | value 100.0 vs 100 | right | T | P0 |
| F11-BP02 | value 102.0 vs 100 (exactly 2.0%) | right (not > 2%). Pin float handling: 102.00000000000001 | T | P0 |
| F11-BP03 | value 102.01 vs 100 | wrong | T | P0 |
| F11-BP04 | value 98.0 vs 100 | `|98/100-1| = 0.02` right; 97.99 wrong. **Ambiguity** A3: ratio direction (value/label vs label/value) differs at the boundary (98 vs 100: 0.0200 vs 0.02041) | T | P0 |
| F11-BP05 | Octave: value 174 vs 87; value 87 vs 174; value 43.5 vs 87 | wrong in all (charter) | T | P0 |
| F11-BP06 | Third (x1.5): 120 vs 80 | wrong | T | P1 |
| F11-BP07 | **Warp tempo vs value**: value 85.0 (right) but `warp_bpm` 87.3 (> 2% from 85) with green | Counted wrong (what Live plays is what the user hears). **Ambiguity** A4: spec gates "value"; assurance recommends both `value` and `warp_bpm`. Until decided, the harness reports both and fails on either | T | P0 |
| F11-BP08 | `value` null (`?? BPM`) with level red/yellow | Not green, so not in SER; counted flagged; and "correct-but-flagged" is false (no value) | T | P0 |
| F11-BP09 | `value` null but level green (scorer bug) | G6-class failure: `INVALID_RESULT`, gate fails | T | P0 |
| F11-BP10 | Label missing for BPM, key labeled | BPM dimension unlabeled: clip wrong iff key wrong; clip still counted green if green. **Ambiguity** A5: should a green with one unlabeled dimension count in the SER denominator? Recommend: counted but reported as "partially labeled"; the denominator note appears in the report | T | P0 |
| F11-BP11 | Label `bpm_true` of 0, negative, NaN, > 400, text | Rejected at load (exit 2 naming the row) | T | P0 |
| F11-BP12 | BPM label with a decimal comma or trailing spaces/unit (`87,0`, `87 BPM`) | Rejected or parsed deliberately; documented | T | P1 |
| F11-BP13 | Tempo changes inside a clip (label is the user's perceived tempo) | n/a; recorded | T | P2 |
| F11-BP14 | Oracle cross-check on 5 000 random (value, label) pairs | Harness == `oracle.py` | S | P0 |

## KY. Key correctness oracle

Wrong unless tonic and mode exactly equal. Relative counts as wrong.

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-KY01 | `D minor` vs `D minor` | right | T | P0 |
| F11-KY02 | `F major` vs `D minor` (relative) | wrong | T | P0 |
| F11-KY03 | `D major` vs `D minor` (parallel); `A minor` vs `E minor` (fifth) | wrong | T | P0 |
| F11-KY04 | Enharmonic: `C# minor` vs `Db minor`, `A# major` vs `Bb major`, `Gb major` vs `F# major` | right (same tonic number). Each of the 12 pitch classes in both spellings | T | P0 |
| F11-KY05 | Mode spellings in labels: `min`, `minor`, `m`, `Dm`, `d`, `maj`, `Major`, `M` | All map to the same; ambiguity `M`/`m` documented; case-sensitive handling pinned | T | P1 |
| F11-KY06 | Label unparsable (`H minor`, empty, `D dorian`) | Rejected at load; not "wrong" and not "right" | T | P0 |
| F11-KY07 | Result key null at green | `INVALID_RESULT` (see BP09) | T | P0 |
| F11-KY08 | All 24 labels vs all 24 results (576 pairs): right iff equal | Matches oracle | S | P0 |
| F11-KY09 | Label with two keys (`C major / A minor`) | Rejected (the user must choose) | T | P1 |
| F11-KY10 | "No tonal key" clips (percussion, atonal) label `none` | Defined: gold with `key_true=none` counts only for BPM; any green key on it is wrong. **Ambiguity** A6 | T | P1 |

## D. SER definition and denominator (R1-3)

SER = (wrong AND green) / green, over **gold** labels only. A clip is wrong if any labeled dimension is wrong. "Green" = clip level green (worst of bpm, key, downbeat, system).

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-D01 | Corpus 30 green right, 0 wrong | SER 0.0, `n_green 30` | T | P0 |
| F11-D02 | 28 right + 2 wrong greens | SER 2/30 = 6.67% -> G3 fails | T | P0 |
| F11-D03 | 30 green: 1 wrong (3.33%) pass; at 31 greens with 2 wrong (6.45%) fail; boundary: 5.0% exactly (e.g. 1 wrong of 20 is n<30), 40 greens with 2 wrong = 5.0% -> pass (> 5% fails); 41 with 3 wrong fails | Pins `>` not `>=` | T | P0 |
| F11-D04 | Yellow and red wrong clips do not enter numerator or denominator | Pass | T | P0 |
| F11-D05 | A clip is green only if the clip level is green: BPM green + key yellow = not green | Pass | T | P0 |
| F11-D06 | A green clip wrong on key only; right on BPM | wrong | T | P0 |
| F11-D07 | Each clip counted once even with 3 label rows from `audit` and `review` | Deduped per clip by latest `labeled_at`; conflicts reported (see LB04) | T | P0 |
| F11-D08 | Unlabeled clips never enter SER; report shows `unlabeled` count | Pass | T | P0 |
| F11-D09 | Clips with `skip` verdicts in both dimensions: excluded from SER entirely (not "right") | Pass | T | P0 |
| F11-D10 | Gold greens counted after G6/INVALID_RESULT exclusions? An invalid result must fail the gate; not be dropped to improve the rate | Gate fails | T | P0 |
| F11-D11 | Downbeat: SER is BPM and key only; `downbeat_ok` reported separately (M3: downbeat F-measure dropped) | A wrong downbeat on a green clip is reported as "downbeat wrong-green" count, not in SER. **Ambiguity** A7: a green clip with a wrong downbeat lands the clip off-grid: arguably R1-wrong | T | P0 |
| F11-D12 | Property: moving a wrong green to yellow never increases SER; adding a right green never increases SER | H | P1 |

## G1. Estimator stamp

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-G1-01 | All snapshots stamp == pinned stamp | pass | T | P0 |
| F11-G1-02 | One snapshot with `skey` hash different | G1 fail, message "regenerate snapshots", names the clip | T | P0 |
| F11-G1-03 | Stamp key missing (no `segmenter`), extra key, null value, empty string | Fail | T | P0 |
| F11-G1-04 | Mixed stamps A and B across snapshots (neither equals the pinned) | Fail | T | P0 |
| F11-G1-05 | `signals_schema` 1 vs 2, `segmenter` version bump in code but not in snapshots | Fail (pinned stamp is read from the code constants, not from snapshots themselves) | T | P0 |
| F11-G1-06 | Where the pinned stamp lives: in code (`estimators.version`) and `baseline.json`; they disagree | Fail | T | P0 |
| F11-G1-07 | Synthetic snapshots carry the same stamp requirement (G5 uses them) | Pass | T | P0 |
| F11-G1-08 | Stamp excludes `thresholds` (thresholds change must not force re-extraction) | Pass | T | P1 |

## G2. Baseline regression

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-G2-01 | Clip right-or-flagged in baseline and now wrong-and-green | G2 fail naming clip | T | P0 |
| F11-G2-02 | Clip wrong-green in baseline and still wrong-green | G2 does not newly fail, but G3 still counts it (baseline never forgives) | T | P0 |
| F11-G2-03 | New clip (not in baseline) wrong-and-green | G2 fail (new clip treated as previously not wrong-green) | T | P0 |
| F11-G2-04 | Clip removed from snapshots but still in baseline | Reported `removed`; fail unless acknowledged via `accept` (a clip cannot vanish unnoticed). **Ambiguity** A8 | T | P0 |
| F11-G2-05 | Clip's label changed from right to wrong (user relabel) | Treated as newly wrong; fail until accepted with the label diff visible | T | P1 |
| F11-G2-06 | `accept` rewrites `baseline.json` deterministically; diff only contains changed clips; prints "NEWLY WRONG-GREEN: n" listing them; refuses (exit non-zero or requires `--allow-wrong-green`) when wrong-greens would be baked in | **Ambiguity** A9: spec says only "diff reviewable". Assurance expects the loud list at minimum | T | P0 |
| F11-G2-07 | `accept` run when other gates (G1, G5, G6) fail | Refuses | T | P0 |
| F11-G2-08 | Baseline file missing / invalid JSON / schema mismatch | Exit 2; never treated as empty baseline (empty baseline would make every old wrong-green "known") | T | P0 |
| F11-G2-09 | Baseline `calibrated` field/`thresholds` version differs from thresholds file: warn that baseline is for another version | Pass | T | P1 |
| F11-G2-10 | Hand-edited baseline (flip a clip to right): detect with a checksum of the baseline contents computed from the snapshots+labels at accept time (`derived_from` hash). **Ambiguity** A10: tamper evidence not specified | T | P1 |

## G3. SER gate and provisional state

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-G3-01 | 29 gold greens, 0 wrong | Exit 0, but output and report say **"provisional: insufficient evidence"**, not a bare PASS; JSON `verdict:"provisional"` | T | P0 |
| F11-G3-02 | 29 gold greens, 5 wrong (17%) | Still provisional but loudly shows "SER 17.2% (n=29, provisional)" and does not hide it. Does it fail CI? Spec: G3 fails only with >= 30. **Ambiguity** A11: at least a warning annotation in the Actions summary | T | P0 |
| F11-G3-03 | 30 gold greens 0 wrong: gate passes; report includes Clopper-Pearson upper bound 9.5% (one-sided 95%) next to 0.0% | Pass; both numbers | T | P0 |
| F11-G3-04 | 30 gold greens, 2 wrong (6.7%) | G3 fail | T | P0 |
| F11-G3-05 | 100 gold greens, 5 wrong exactly (5.0%) pass; 6 wrong fail | Pass/fail | T | P0 |
| F11-G3-06 | `calibrated=true` in thresholds with 29 gold greens (m1) | G3 fail ("calibrated without evidence") | T | P0 |
| F11-G3-07 | `calibrated=true` with 30+ gold greens and SER <= 5% | Pass | T | P0 |
| F11-G3-08 | `calibrated=true`, then labels are removed or sources reclassified so greens fall below 30 | Fail | T | P0 |
| F11-G3-09 | Gold greens from only one source (all `audit`): counted, report breakdown per source shows the skew | Pass | T | P1 |
| F11-G3-10 | Gold greens that are mostly the same artist/clip repeated (duplicates by sha/audio id) | Dedupe by clip id; **Ambiguity** A12: no audio-level dedupe | T | P2 |

## G4. Green-fraction guard

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-G4-01 | 30 gold labels, 8 green (26.7%) | G4 fail | T | P0 |
| F11-G4-02 | 30 gold labels, 9 green (30.0%) | pass (fails only `< 0.3`) | T | P0 |
| F11-G4-03 | 29 gold labels, 0 green | Provisional (no G4 yet) with message | T | P0 |
| F11-G4-04 | G4 uses gold labels count in the denominator, not all clips | Pass | T | P1 |
| F11-G4-05 | Always-yellow scorer (mutant: everything yellow) with 40 gold labels: SER 0 but G4 fails | Pass | T | P0 |

## G5. Synthetic fixtures

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-G5-01 | Synthetic labels derived from the generator manifest (`service/golden/synthetic/make.py`): BPM true value and key true value exact | Pass | T | P0 |
| F11-G5-02 | Any synthetic clip wrong-and-green | G5 fail naming it | T | P0 |
| F11-G5-03 | Synthetic snapshots are **committed signals**, not extracted in CI (F4 clarification: CI never loads S-KEY weights; `CRATE_CI=1`). The spec text for G5 says "extracted in CI with CPU torch": **Ambiguity** A13: which one runs? Assurance requires: `golden.yml` evaluates committed synthetic snapshots (always) and a separate local/macOS job re-extracts them and compares the stamp+signals | T | P0 |
| F11-G5-04 | CI has no key model: a synthetic key clip with no snapshot signals can't be silently skipped; missing -> G5 fail ("synthetic key unmeasured") | Pass | T | P0 |
| F11-G5-05 | Number of synthetic clips covered >= the F4 list (BPM 70/85/92/128/140/171.43/174, key sets); count printed; shrinking the set fails | Pass | T | P0 |
| F11-G5-06 | Synthetic wrong-but-flagged OK; synthetic right-but-flagged reported (false alarm), not failed | Pass | T | P1 |
| F11-G5-07 | Synthetic data never counted in gold SER or `n_green` (separate section) | Pass | T | P0 |
| F11-G5-08 | Adversarial synthetic set owned by F11 (assurance adds): octave-ambiguous 85/170, relative key, double-time hats, 3-against-4 polyrhythm, tempo ramp, silence-padded, pitch-shifted: each must not be green-wrong | Pass | T/X | P0 |

## G6. Level presence

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-G6-01 | Result with `level` missing at the top | G6 fail | T | P0 |
| F11-G6-02 | `bpm.level`, `key.level`, `downbeat.level`, `system.level` each missing in turn | Fail for each | T | P0 |
| F11-G6-03 | `level: null`, `""`, `"Green"`, `"orange"`, 0 | Fail | T | P0 |
| F11-G6-04 | Result validated against `result.v1.json` (the contract), not a handwritten check | Pass | T | P0 |
| F11-G6-05 | Result for an analysis failure (`ANALYSIS_FAILED`) has red level | Pass | T | P0 |
| F11-G6-06 | Every re-scored clip, not a sample | Count printed == clips | T | P0 |
| F11-G6-07 | Baseline results (stored) also validated | Pass | T | P1 |
| F11-G6-08 | Capture records (`capture.v1`) with a result but no `level` (F6 serializer) in the exported corpus | Fail | T | P0 |

## MT. Mutation test (the gate must be able to fail)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-MT01 | `tests/golden/mutant_thresholds.toml` loads through the **strict** F5 loader (every key present; accepts everything: e.g. all `*_min` 0, `*_max` huge, octave band empty) | Loads; no loader bypass (a mutant that only loads because the loader is lenient would also hide missing keys in production) | T | P0 |
| F11-MT02 | Under the mutant every clip in `known_wrong.jsonl` scores `green` (assert before the gate runs) | All green, else the mutation test is vacuous -> test fails | T | P0 |
| F11-MT03 | `known_wrong.jsonl`: >= 30 gold greens, all wrong on BPM or key, each with a label (so G3 can fire); includes octave, relative, parallel, fifth cases | Count assertions | T | P0 |
| F11-MT04 | Run gate on mutant + known_wrong: exit code exactly the "gate failure" code (1), and stdout/JSON lists G3 (and G2) as failed; **not** exit 2 (crash/IO) | Pass; otherwise false assurance | T | P0 |
| F11-MT05 | The CI step asserts failure for the right reason (grep `G3 FAIL` in output) and passes only when the gate failed; the step fails if the gate exits 0 or 2 | Pass | W | P0 |
| F11-MT06 | Delete `known_wrong.jsonl` or the mutant file: mutation step fails (not skipped) | Pass | T/W | P0 |
| F11-MT07 | Real thresholds on known_wrong: the gate is not necessarily failing; but records result (documents how many of the known-wrong are caught as non-green by the production scorer: **catch rate**) | Report; informative | T | P1 |
| F11-MT08 | Second mutants: (a) scorer returns green always; (b) labels flipped; (c) G3 constant 0.05 -> 0.5 in source; (d) comparison `>` -> `>=`; each makes a test fail (a mini mutation suite via monkeypatching) | Each detected | T | P0 |

## LB. Labels file

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-LB01 | Labels carry absolute `bpm_true` and `key_true` (resolved at export from the verdict and the displayed value at review time), not verdict-relative | Verdict-only row (`double`, `relative`) rejected or resolved at export; never evaluated against a re-scored value. **Ambiguity** A14: `review/1` has verdicts and optional `true_bpm`/`true_key`; `correct`, `double`, `half`, `relative` need the displayed value | T | P0 |
| F11-LB02 | Export round trip F17 -> `labels.csv`: `review/1` verdict `correct` on displayed 87.0 yields `bpm_true 87.0`; verdict `double` yields 174.0; `half` 43.5; `wrong` without `true_bpm` is not a usable label (excluded, flagged); `skip` excluded | Pass (X with F17) | T/X | P0 |
| F11-LB03 | `label_page` and `audit` sources are gold; `apply` source (review.source enum in §3.2) is not listed as gold in §4.6. **Ambiguity** A15 | Pinned in the plan; unknown source -> exit 2 | T | P0 |
| F11-LB04 | Duplicate rows per clip: identical -> dedupe; conflicting (87 then 174) -> latest wins with a WARNING in the report, **or** exit 2. Decision documented; never both counted | Pass | T | P0 |
| F11-LB05 | Orphan label (clip id not in snapshots): exit 2 or counted `orphan` and fail | Pass | T | P0 |
| F11-LB06 | Snapshot with no label: counted `unlabeled` only | Pass | T | P1 |
| F11-LB07 | CSV hazards: BOM, CRLF, quoted commas, embedded newline, UTF-8 titles/emoji, trailing blank lines, duplicated header | Parsed or loud error | T | P1 |
| F11-LB08 | Row with `labeled_at` in the future or missing | Defined | T | P2 |
| F11-LB09 | `silver.csv` rows are never read by SER; the same clip in both: gold wins and silver ignored for it | Pass | T | P0 |
| F11-LB10 | Labels add-only audit: git history check helper `labels-diff` shows removed gold rows (a relabel to hide a wrong-green) | Report lists removed/changed labels vs baseline | T | P1 |

## SV. Silver and datasets (never gated)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-SV01 | 100 silver rows, all wrong and green | Exit code unchanged; separate section in the report with its own SER-like numbers labelled "silver: not evidence" | T | P0 |
| F11-SV02 | Silver-derived values (Samplette `t_meta`) vs result agreement: coverage % report | Pass | T | P1 |
| F11-SV03 | GiantSteps/GTZAN rows: a third section `secondary datasets`, never gold; never in `n_green` for G3/G4 | Pass | T | P0 |
| F11-SV04 | Mixing: a dataset clip id equals a user clip id | Gold wins; dataset row ignored | T | P1 |
| F11-SV05 | Source column typo (`Gold`, `user `) | Exit 2 | T | P0 |
| F11-SV06 | Silver counts toward the "provisional" decision? | No | T | P0 |
| F11-SV07 | Prefill logic (F17) reading silver does not write into `labels.csv` without user confirm (X with F17) | Pass | X | P0 |
| F11-SV08 | Report states for the silver section: "Samplette/Discogs values are not ground truth" | Present | T | P2 |

## RG. Regression gates (M3)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-RG01 | BPM accuracy (within +/-2% **or** the octave class as labelled) falls more than 2 points below `baseline.json` | Fail | T | P0 |
| F11-RG02 | Falls by exactly 2.0 points | Pass (pin the rule; fail only when > 2) | T | P0 |
| F11-RG03 | Key-exact accuracy falls by 2.1 points | Fail | T | P0 |
| F11-RG04 | Definition mismatch: SER treats octave as wrong, the BPM accuracy metric accepts "octave class as labelled". **Ambiguity** A16: text is "BPM accuracy (within +/-2% or the octave class as labelled)": octave-wrong results count as accurate in the regression metric, hiding a drop in octave correctness. Assurance expects the metric to report strict accuracy and octave-confusion rate separately; the gate runs on both | T | P0 |
| F11-RG05 | Accuracy computed over the same clip set (gold) as the baseline; if the set changed (clips added), compare on the intersection and print both | Pass | T | P0 |
| F11-RG06 | `accept` refuses to lower baseline accuracy silently: prints the delta and requires `--allow-regression` | Pass | T | P0 |
| F11-RG07 | Accuracy on 0 clips: no divide-by-zero; "n/a" with provisional | Pass | T | P0 |
| F11-RG08 | Regression gates run on yellow/red too (they measure accuracy of the shown value, flagged or not) | Pass | T | P1 |

## RP. Report (`docs/calibration-report.md` + CI artifact)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-RP01 | Sections present, in order: header (thresholds sha, version, calibrated, stamp, data hash), per-class counts (n green/yellow/red), SER with Clopper-Pearson 95% upper bound, false-alarm rate (correct-but-flagged / flagged), calibration table (per level: n, accuracy), counts per reason, per-label-source breakdown, silver, datasets, regression gates, gate verdicts | Each heading asserted | T | P0 |
| F11-RP02 | < 30 gold greens prints exactly "provisional: insufficient evidence" near the top and next to the SER figure | Pass | T | P0 |
| F11-RP03 | Clopper-Pearson: k=0,n=30 -> upper 0.0950 (one-sided 95%) and 0.1157 (two-sided 95%); k=2,n=40; k=n; n=0 -> "n/a". Compare with `scipy.stats.beta.ppf` | Equal 1e-6. **Ambiguity** A17: m2 says "95% upper bound": one-sided assumed | T | P0 |
| F11-RP04 | Per-class counts sum to total clips; per-class correct counts sum to correct | Pass | T | P0 |
| F11-RP05 | False-alarm rate: (correct-but-flagged) / (flagged); flagged = yellow+red; zero flagged -> n/a | Pass | T | P0 |
| F11-RP06 | Calibration table: accuracy per level with n; empty level shows n=0 not 100% | Pass | T | P1 |
| F11-RP07 | Reason counts match a recount from the results | Pass | T | P1 |
| F11-RP08 | Per-source breakdown sums to gold labels | Pass | T | P1 |
| F11-RP09 | Deterministic: no timestamps/absolute paths/hostnames in the committed report; two runs identical bytes; ordering stable | Pass | T | P0 |
| F11-RP10 | The report and the gate verdicts come from the same computed object (no recomputation divergence): change data, both change | Pass | T | P0 |
| F11-RP11 | Markdown renders (tables well-formed; `markdownlint`/column counts) | Pass | T | P2 |
| F11-RP12 | A failing gate appears at the top of the report with the failing clips (id, label, value, level, reasons) | Pass | T | P0 |
| F11-RP13 | The report lists wrong-and-green clips by id always, even when SER passes | Pass | T | P0 |
| F11-RP14 | `calibrated` state vs "calibrating" wording matches thresholds | Pass | T | P1 |

## BM. Real-music BPM/key evidence (followups: major F11, F4/F5 key wrong-green 11%)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-BM01 | GiantSteps Key (about 604 clips) and Tempo annotation snapshots from `~/Dev/crate-capture-data` (outside git; user approved): `crate-golden snapshot --dataset giantsteps` produces committed snapshots (signals only, no audio) so CI scores them | Snapshots in repo; sizes < 5 MB | S/M | P0 |
| F11-BM02 | Measured key wrong-green on GiantSteps with the production thresholds: reported with n_green and the CP bound; target <= 5% (followup major) | Number in bench | M | P0 |
| F11-BM03 | Measured BPM wrong-green on GiantSteps tempo audio (annotations downloaded; audio to fetch) | Number in bench; if audio unavailable the bench states "BPM on real music: not measured" and the followup stays open | M | P0 |
| F11-BM04 | Dataset results are in the secondary section only | Pass | T | P0 |
| F11-BM05 | GTZAN genre mix (non-EDM) included to counter the EDM-only bias; report per-dataset | Pass | M | P1 |
| F11-BM06 | Dataset clip lengths are 30 s (GTZAN) and 2-min GiantSteps excerpts: `active_s < 30` => never green; report notes how many GTZAN clips can never be green | Pass | T | P1 |

## TU. Tuning and calibration (`calibrate`)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-TU01 | `calibrate` reads snapshots+labels and proposes only the tunable knobs (`c_es_min`, `drift_max`, `margin_min`, plus `sk_margin`/`sk_vote` per followup, octave band edges, metadata tolerance); writes a proposal file, never edits `thresholds.toml` itself | Pass. **Ambiguity** A18: ownership of `thresholds.toml` edits (F5 owns the file; F11 tunes) | T | P0 |
| F11-TU02 | Applying a proposal bumps `version` and keeps `calibrated=false` until G3 passes with >= 30 gold greens; `calibrated` flip is a separate reviewed commit | Pass | T | P0 |
| F11-TU03 | Held-out split: tuning on set A, report on set B (m3); same clip never in both; the seed is fixed | Pass | T | P0 |
| F11-TU04 | Tuning on GiantSteps then reporting the same GiantSteps numbers as evidence: report marks "tuned on this set; optimistic" | Pass | T | P0 |
| F11-TU05 | Tuning cannot loosen below safe floors (`margin_red`, `active_green_s` 30, octave rules stay fixed: "Everything else is a fixed rule") | Rejected knobs | T | P0 |
| F11-TU06 | After tuning, key wrong-green on GiantSteps <= 5% **and** green fraction >= 30% (G4) simultaneously; otherwise the proposal says infeasible | Pass | M | P0 |
| F11-TU07 | The stamp and snapshots remain valid after threshold change (no re-extraction needed) | Pass | T | P1 |
| F11-TU08 | Octave band edges retune (USER decision A): proposal can only widen/shift, never remove the cap while `OCTAVE_AMBIGUOUS` has wrong-greens in labels | Pass | T | P0 |

## SN. Snapshots (`crate-golden snapshot`, `export`)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-SN01 | Snapshot of a capture directory copies the persisted signals (no re-extraction); includes stamp, meta (`t_meta`, `k_meta`, `capture_health`, timeline flags) | Pass | T | P0 |
| F11-SN02 | Snapshot writing is atomic (tmp + rename) and sorted by clip id; byte-identical re-run | Pass | T | P0 |
| F11-SN03 | Capture with `analysis_failed` or `ANALYZER_UNAVAILABLE` stub result: snapshot holds a marker so the gate counts it red (E05) | Pass | T | P0 |
| F11-SN04 | Privacy: snapshots contain titles/artists/YouTube ids only, no file paths or audio; private repo note | Pass | T | P2 |
| F11-SN05 | Size growth: 1 000 clips < 10 MB; `eval` on 1 000 clips < 30 s | Pass | S | P1 |
| F11-SN06 | Snapshot of the same capture after a rescore with a new analyzer version (stamp differs) is a new entry, not an overwrite of the old (history kept for G1 diagnostics) | Pass. **Ambiguity** A19 | T | P1 |
| F11-SN07 | `export` writes gold rows only for user-confirmed verdicts; silver rows from metadata only; round trip with F17 (X) | Pass | T/X | P0 |

## W. Workflow (`golden.yml`) (R1-16)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-W01 | `actionlint` clean; `uv sync --frozen`; runs `crate-golden eval` then the mutation step then report upload | Pass | W | P0 |
| F11-W02 | No `continue-on-error`, no `|| true`, no `if: always()` on the eval/mutation steps; report upload uses `if: ${{ !cancelled() }}` so a failed gate still uploads the report | Grep + lint | S | P0 |
| F11-W03 | Triggers: `pull_request` for every PR (M3), `push` to main, `workflow_call` (F18 reuses). If path filters exist they include `service/src/crate_capture/scoring/**`, `thresholds.toml`, `golden/**`, `contracts/**`, `service/golden/**`; recommend none | Pass | W | P0 |
| F11-W04 | A PR that changes only `thresholds.toml` (loosen `drift_max`) triggers golden and fails when it lets a wrong-green through (use a throwaway PR with `known_wrong` seeded in snapshots) | Fail as expected | W | P0 |
| F11-W05 | A docs-only PR: golden runs (cheap) or is skipped; if skipped, `ci-ok` (F1) does not read "skipped" as "passed" for changed code paths | Pass (F1 followup) | W | P0 |
| F11-W06 | Runtime < 2 min on ubuntu-latest, with a cold cache and a warm cache; no network access except pip/uv | Time in bench | W | P1 |
| F11-W07 | Required status: `golden` is listed in `ci-ok` `needs:` (branch protection unavailable; the leader's rule needs the check name) | Pass. **Ambiguity** A20 (F1 C6) | W | P0 |
| F11-W08 | Concurrency: two pushes cancel the older; the cancelled run is not treated as pass | Pass | W | P1 |
| F11-W09 | Cache keys cannot serve stale snapshots or stale `.venv`; snapshots come from the checkout | Pass | W | P1 |
| F11-W10 | No secrets, no model downloads; `HF`/`torch` hub access blocked in the job (env `CRATE_CI=1`) and the eval path never loads S-KEY | Pass | W | P0 |
| F11-W11 | The workflow's job summary shows the verdict lines and the "provisional" notice | Pass | W | P1 |

## DT. Determinism

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F11-DT01 | Shuffled input order of snapshots/labels -> identical report/verdict | Equal | T | P0 |
| F11-DT02 | Python hash seeds 0..5 | Equal | T | P0 |
| F11-DT03 | Float formatting (percentages to 1 decimal, fixed locale); locale `de_DE` env | Equal | T | P1 |
| F11-DT04 | macOS arm64 vs ubuntu: same `baseline.json` bytes for the same inputs (no numpy-version-dependent rounding at boundaries) | Equal | W/M | P1 |
| F11-DT05 | Tolerance edge values (BP02) identical on both platforms | Equal | W | P1 |
| F11-DT06 | Time-of-day/timezone independence | Equal | T | P2 |

## V. Independent verification (assurance scripts, run at integration)

| ID | Case | Expected |
|---|---|---|
| F11-V01 | `oracle.py` vs harness on 200 random corpora (random counts, labels, levels): SER, n_green, per-class counts, accuracy, CP bound, gate verdicts agree | 200/200 |
| F11-V02 | Fuzz: corrupt one character in each of the four data files (every position class), expect exit code 2 or a defined verdict, never exit 0 with a changed result | Pass |
| F11-V03 | Take the real production thresholds and the real committed snapshots at the F11 merge; run `eval` and confirm the verdict equals what the F11 bench claims | Equal |
| F11-V04 | Break-it list (assurance, one per gate): flip one `>` in each gate and rerun the suite; each flip must turn at least one test red | 6/6 caught |

## What the author's bench must show (`.team/features/F11/bench.md`)

1. pytest output with counts, and the list of crafted inputs that make each of G1..G6 fail (one command per gate with the failing output and exit code).
2. The mutation run: the exact command, exit code 1, the `G3 FAIL` line, proof that every `known_wrong` clip is green under the mutant, and the count of greens (>= 30).
3. A sample report generated from synthetic + the available snapshots with every section present, including the "provisional: insufficient evidence" line (< 30 gold greens), the Clopper-Pearson bound, false-alarm rate, calibration table, reason counts.
4. A real workflow run (or `act`) of `golden.yml` with timings; the run where it fails on a deliberately bad PR.
5. Measured numbers on real music: GiantSteps key wrong-green (n_green, rate, CP bound), BPM on whatever real tempo audio was available (or "not measured"), plus the thresholds proposal and whether wrong-green <= 5% and green fraction >= 0.3 hold together.
6. The file formats chosen for `labels.csv`, `silver.csv`, `snapshots.jsonl`, `baseline.json` (A1), and a statement of how verdicts become absolute labels (A14).
7. Decisions on A1..A20.

## Ambiguities and spec gaps for the leader

- **A1.** On-disk schemas of the four golden files are unspecified.
- **A2.** Exit policy for an empty/degenerate corpus.
- **A3.** Direction of the BPM ratio at the 2% boundary (`value/label`, per charter).
- **A4.** The gate measures `bpm.value`, but Live plays `warp_bpm`; they can differ by up to the metadata tolerance. Gate both.
- **A5.** Greens with one labeled dimension: count them or not.
- **A6.** Labels for atonal clips.
- **A7.** Downbeat wrong on a green clip is outside SER but off-grid in Live (R4 and R1).
- **A8.** Removing a clip from the corpus must be a visible act.
- **A9.** `accept` semantics when it would bake in wrong-greens.
- **A10.** Tamper evidence for `baseline.json`.
- **A11.** Provisional state: CI exit 0 with a warning annotation, or a non-blocking state.
- **A12.** Duplicate audio under different ids.
- **A13.** G5 "extracted in CI with CPU torch" vs F4 "CI never loads S-KEY weights".
- **A14.** Verdict-only reviews must be resolved to absolute values at export.
- **A15.** Which `review.source` values are gold (`apply` is not in §4.6).
- **A16.** The BPM accuracy metric "or the octave class as labelled" conflicts with the strict SER definition.
- **A17.** One-sided vs two-sided CP bound.
- **A18.** Who edits `thresholds.toml` during calibration (F5 owns it; the F5/F4 override-key followup).
- **A19.** Snapshot history on analyzer upgrades.
- **A20.** `golden` as a required check in `ci-ok` (F1 C6).

## Counts

About 235 cases: 10 exit/integrity, 6 scoring, 14 BPM, 10 key, 12 SER, 8 G1, 10 G2, 10 G3, 5 G4, 8 G5, 8 G6, 8 mutation, 10 labels, 8 silver, 8 regression, 14 report, 6 real-music, 8 tuning, 7 snapshots, 11 workflow, 6 determinism, 4 independent checks; the R1 table has 19 paths.
