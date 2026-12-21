# F11 bench: golden harness + gate

Date 2026-12-21. Apple M5, macOS, Python 3.12 (uv), branch `team/f11-golden`. Real models only for the
local snapshot step (Beat This final0 8c328b45, S-KEY 80d9590, Essentia 2.1-beta6-dev).

## 1. Tests

```bash
cd service
CRATE_CI=1 uv run --frozen pytest -q tests/golden          # 126 passed, 3.3 s
CRATE_CI=1 uv run --frozen pytest -q -m "not slow and not mac"   # 818 passed (whole service)
uv run --frozen ruff check . && uv run --frozen ruff format --check .   # clean
actionlint .github/workflows/golden.yml .github/workflows/ci.yml        # clean
```

## 2. Each gate failing on a crafted input (real CLI, copy of `service/golden/`)

Script: a copy of the committed corpus, one mutation each, `crate-golden eval --dir <copy>`.

| gate | crafted input | exit | line |
|---|---|---|---|
| G1 | one synthetic snapshot stamped `essentia=2.1-beta7` | 1 | `G1 FAIL (22/23 snapshots at the pinned stamp; regenerate snapshots)` |
| G2 | one new gold clip, green, labelled with the relative key | 1 | `G2 FAIL (1 newly wrong-green, 0 removed without accept)` |
| G3 | 28 right + 2 wrong gold greens (all accepted in baseline would still fail G3) | 1 | `G3 FAIL (SER 6.7% on 30 gold greens)` |
| G4 | 30 gold labels, all yellow (margin 0.05) | 1 | `G4 FAIL (green fraction 0.0% of 30 gold labels)` |
| G5 | synthetic clip at 120 BPM, truth 240 | 1 | `G5 FAIL (24 synthetic clips, 1 wrong-green, 0 missing, 0 unmeasured)` |
| G6 | scorer patched to emit `key.level = "orange"` | 1 | `G6 FAIL (0/23 results valid)` |
| G7 (M3) | baseline synthetic BPM accuracy 90% vs 85% now | 1 | `G7 FAIL (synthetic bpm 85.0% (baseline 90.0%); ...)` |

Unit tests also cover partial/extra stamps, removed clips, relabels, SER boundaries (5.0% passes, >5% fails),
`calibrated=true` below 30 greens (m1), unmeasured synthetic, invalid/missing levels per block, null signals →
red `ANALYSIS_FAILED`, a scoring crash → exit 2 naming the clip, tampered / missing baseline → exit 2.

## 3. Mutation test

```bash
uv run --frozen crate-golden eval --snapshots tests/golden/known_wrong.jsonl \
  --labels tests/golden/known_wrong_labels.csv --baseline tests/golden/known_wrong_baseline.json \
  --silver tests/golden/none.csv --thresholds tests/golden/mutant_thresholds.toml ; echo $?
```
Output: `G1 PASS`, `G2 FAIL (34 newly wrong-green)`, `G3 FAIL (SER 100.0% on 34 gold greens)`, `G6 PASS`,
exit **1**. 34 known-wrong gold clips (8 relative, 8 parallel, 8 fifth keys, 4 octave, 3 at 5% off, drift,
short audio, 3:2). Tests assert all 34 are green under the mutant (not vacuous) and **0/34** green under the
production thresholds (catch rate 100%). The mutant loads through F5's strict loader. golden.yml checks exit
code == 1, `G3 FAIL` and `G1 PASS`, so a crash (2) or a stale stamp cannot make the step pass.

## 4. Committed gate state

`crate-golden eval` on main data: 23 synthetic snapshots, 0 gold. All gates pass, verdict
**PROVISIONAL** ("provisional: insufficient evidence", 0 gold greens). Synthetic: BPM green 12/20, key green
18/21, wrong-green 0 (click_171.43, click_174, halftime_170 are caught by OCTAVE_AMBIGUOUS / EST_OCTAVE).
Gate + harness tests take ~4 s locally; CI time is dominated by `uv sync` (same as the service job), so the
golden job should stay well under 2 min warm. Not yet run on GitHub (no push from this branch).

## 5. Real music: GiantSteps Key (600 previews, EDM, ~2 min)

```bash
uv run --frozen crate-golden snapshot giantsteps ~/Dev/crate-capture-data/giantsteps_key \
  --tempo-root ~/Dev/crate-capture-data/giantsteps_tempo/giantsteps-tempo-dataset-0b7d47b... \
  --out ~/Dev/crate-capture-data/snapshots/giantsteps_key.jsonl      # 30 min, 0 decode errors
uv run --frozen crate-golden report --secondary ~/Dev/crate-capture-data/snapshots/giantsteps_key.jsonl --calibrate
```
Labels: key from `keys_gs+` (476 usable; ambiguous `X | Y` and `other` skipped). BPM: GiantSteps Tempo v2 for
the 43 tracks in both sets (the README's "superset" claim is wrong: overlap is 43), else the Beatport listing
(integer, noisier; 499). No metadata fed to the scorer. Per-dimension levels.

| production thresholds | labelled | green | wrong-green | rate | CP95 upper |
|---|---|---|---|---|---|
| key | 476 | 299 (63%) | 20 | **6.7%** | 9.6% |
| BPM (all labels) | 542 | 244 (45%) | 1 | **0.4%** | 1.9% |
| BPM, GS Tempo v2 labels only | 43 | 8 | 0 | 0% | 31% |
| clip (needs downbeat too) | 596 | 115 | 8 | 7.0% | 12.2% |

- Key wrong-greens: 10 fifth, 4 relative, 6 other. S-KEY and Essentia agree on the same wrong key, so no
  agreement rule catches them; only margin/vote separate them.
- The one BPM wrong-green is a 3:2 (99 Beatport vs 148 measured, both estimators agree, downtempo); likely a
  real error, possibly a label error.
- Octave band 70–95: 13 clips capped; 8 were real octave errors (caught), 5 right (false alarms).
- Beatport key fed as `k_meta`: key wrong-green gets *worse* (9.8%) and greens drop to 36%: Beatport keys
  are often wrong, and when they agree with a wrong estimate they confirm it.

### Proposal for the leader (NOT applied to thresholds.toml)

| option | `[key]` | key green | key wrong-green (all) | held-out | clip greens / wrong |
|---|---|---|---|---|---|
| now | margin 0.08, vote 0.6 | 63% | 6.7% (20/299) | 5.3% | 115 / 8 |
| **A (calibrate pick)** | **margin_min = 0.5**, vote 0.6 | 46% | 3.2% (7/218), CP 5.9% | 1.8% | 86 / 5 |
| B (strict) | margin 0.08, **vote_min = 1.0** | 35% | 1.8% (3/168), CP 4.6% | 1.1% | 63 / 2 |

BPM: keep `c_es_min = 1.5`, `drift_max = 0.02` (0.4% already; no knob moves it). Tuned on GiantSteps (EDM):
optimistic for the user's samples, so the user's labels (G3) remain the evidence. My recommendation: A as the
interim value (point < 5% on both halves, keeps G4 comfortable); B if the leader wants the CP bound < 5%.

## 6. File formats (A1) and verdicts (A14)
Documented in `service/golden/README.md`. Labels are absolute values; F17's export must resolve verdicts.

## 7. Rulings applied
A1 README · A2 empty → exit 0 provisional; orphan labels → exit 2 · A3/A4/A16 strict, value and warp_bpm ·
A5 partial labels judged on labelled part, counted in report · A6 `none` · A7 `downbeat_ok=false` on green =
wrong-green · A8/A9 removal and new wrong-green need `accept --force-with-reason` (logged in `changes`) ·
A10 baseline self-sha, shown in report · A11 `::warning::` on GitHub · A12 dedupe by `audio_sha256` ·
A13 committed snapshots only · A15 gold = user, audit, review, label_page, apply · A17 one-sided CP ·
A18 `[estimators.*]` namespace added; values proposed only · A19 rows keyed by stamp, history kept ·
A20 `golden` in ci-ok needs.

## Known gaps / decisions for the leader
- A20: ci-ok can only `need` a job in the same workflow, so ci.yml gained a 3-line `golden:` job that calls
  the reusable `golden.yml`, plus `golden` in needs (4 lines, not 1).
- GiantSteps snapshots (1.7 MB) are kept outside git in `~/Dev/crate-capture-data/snapshots/` (dataset
  licence unverified); the report's secondary section is regenerated locally with `--secondary`. CI never
  sees them (test plan BM01 asked for committed snapshots; not done for that reason).
- Real-music BPM with independent labels: only 43 tracks. The GiantSteps Tempo audio (664) is not fetched;
  BPM follow-up stays open until it or the user's labels exist.
- Not done from the test plan: E07 `--gate` selection (none exists, so nothing can be skipped), E09 signal
  test, LB10 labels-diff helper, BM05 GTZAN (not downloaded), assurance oracle (V*).
- File snapshots assume `timeline_present=true` (else every file is capped by TIMELINE_MISSING).
