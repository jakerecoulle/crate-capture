# F4 bench: estimators on real models

Date 2026-12-21. Apple M5, 32 GB, macOS 25.5, Python 3.12.16 (uv), torch threads = 2, CPU only.
Models: Beat This 1.1.0 `final0` (sha 8c328b45…), vendored S-KEY @80d9590, Essentia 2.1b6.dev1389.

## Commands (from `service/`)

```bash
export CRATE_CAPTURE_MODELS_DIR=$TMP/f4models
uv run --frozen python -m crate_capture.estimators.fetch          # copies the torch-hub cache, sha-checked
uv run --frozen python golden/synthetic/make.py $TMP/f4fx         # 23 fixtures, 4.8 s
uv run --frozen python tests/unit/estimators/bench_f4.py accuracy $TMP/f4fx
uv run --frozen python tests/unit/estimators/bench_f4.py rss    $TMP/f4fx/buffer_180_126_Gmin.wav   # x3, fresh process each
uv run --frozen python tests/unit/estimators/bench_f4.py timing $TMP/f4fx/buffer_180_126_Gmin.wav
uv run --frozen python -I tests/unit/estimators/bench_f4.py giantsteps ~/Dev/crate-capture-data/giantsteps_key 60
uv run --frozen pytest -q -m "not slow and not mac"   # 304 passed (141 F4 unit + F0 contract), 4.3 s
uv run --frozen pytest -q -m "slow or mac" tests/unit # 20 passed, 48 s (real models)
```

## Acceptance criteria

| AC (§6 F4) | Result | Pass |
|---|---|---|
| Synthetic LS BPM within 0.1% at 70/85/92/128/140/171.43/174 (T4) | 50 fps quantized grids: all 7 within 0.1% (unit). The median gap on the same beats is off by +2.0% (140) and +2.9% (171.43), so a median implementation fails the test | yes |
| Phase-jump fixture detected | `phasejump_120_Cmaj`: `phase_jumps = 1`, `t_bt` 119.98 (−0.01%) | yes |
| Windowed S-KEY with vote | 20 s / 10 s hop; 180 s → 17 windows; one window → `sk_vote = null` | yes |
| RSS < 2 GB on a 180 s buffer (T13) | peak RSS **1238 / 1233 / 1234 MB** (3 fresh processes, models + full extraction) | yes |
| Warm ≤ 10 s on the Mac | 120 s segment: **3.04 s** median (3.04, 3.18, 2.91) | yes |
| Model fetch verifies sha, works with the network blocked after | unit: tamper / 404 / truncation / disk-full / idempotent; slow: fresh process with sockets disabled analyses a fixture, stdout empty | yes |

Other numbers: cold model load 2.1–2.4 s; first extraction of 180 s 4.9–5.1 s; 20 sequential 120 s analyses, RSS growth −6 MB (no leak).

## Synthetic fixtures (real models)

| fixture | true | t_bt | err | t_es | err | c_es | jumps | drift | db mode/share | key truth | S-KEY top (margin, vote, windows) | edma | s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| buffer_180_126_Gmin | 126 | 126.0 | +0.00% | 126.0 | −0.00% | 3.72 | 0 | 0.002 | 4/1.0 | G minor | G minor (0.92, 1.0, 17) | G minor | 4.70 |
| click_70_Amin | 70 | 70.0 | +0.00% | 70.0 | +0.00% | 4.23 | 0 | 0.002 | 4/1.0 | A minor | A minor (0.93, 1.0, 5) | A minor | 1.72 |
| click_85_Dmin | 85 | 85.02 | +0.03% | 85.07 | +0.08% | 4.17 | 0 | 0.002 | 4/1.0 | D minor | D minor (0.91, 1.0, 5) | D minor | 1.65 |
| click_92_Fmaj | 92 | 92.01 | +0.01% | 92.0 | −0.00% | 4.18 | 0 | 0.001 | 4/1.0 | F major | F major (0.91, 1.0, 5) | F major | 1.68 |
| click_128_Cmaj | 128 | 128.0 | +0.00% | 128.0 | −0.00% | 3.63 | 0 | 0.001 | 4/1.0 | C major | C major (0.90, 1.0, 5) | C major | 1.59 |
| click_140_Emin | 140 | 139.99 | −0.01% | 140.0 | +0.00% | 3.74 | 0 | 0.003 | 4/1.0 | E minor | E minor (0.91, 1.0, 5) | E minor | 1.61 |
| **click_171.43_Bbmaj** | 171.43 | **85.72** | −50% | **85.71** | −50% | 3.48 | 0 | 0.001 | 4/0.95 | Bb major | Bb major (0.92, 1.0, 5) | Bb major | 1.60 |
| click_174_Cmaj | 174 | **87.01** | −50% | 174.0 | +0.00% | 3.49 | 0 | 0.002 | 4/1.0 | C major | C major (0.90, 1.0, 5) | C major | 1.67 |
| halftime_170_Amin | 170 | 85.0 | −50% | 85.0 | −50% | 3.90 | 0 | 0.000 | 4/1.0 | A minor | A minor (0.91, 1.0, 5) | A minor | 1.72 |
| meter34_120_Dmaj | 120 | 120.0 | −0.00% | 120.0 | +0.00% | 3.61 | 0 | 0.001 | **3**/1.0 | D major | D major (0.90, 1.0, 5) | D major | 1.60 |
| meter44_120_Dmaj | 120 | 119.99 | −0.00% | 120.01 | +0.01% | 3.73 | 0 | 0.003 | 4/1.0 | D major | D major (0.91, 1.0, 5) | D major | 1.60 |
| phasejump_120_Cmaj | 120 | 119.98 | −0.01% | 118.8 | −1.00% | 3.36 | **1** | 0.001 | 4/0.95 | C major | C major (0.91, 1.0, 4) | C major | 1.13 |
| static_120_Amin (T7) | 120 | 119.95 | −0.04% | 120.0 | −0.00% | 3.73 | 0 | 0.001 | **1**/0.43 | A minor | A minor (0.87, 1.0, 5) | A minor | 1.59 |
| steady_90_110_Gmaj | 110 | 110.0 | +0.00% | 110.0 | −0.00% | 3.98 | 0 | 0.001 | 4/1.0 | G major | G major (0.92, 1.0, 8) | G major | 2.28 |
| triads_100_Cmaj | 100 | 100.0 | +0.00% | 99.96 | −0.04% | 3.79 | 0 | 0.001 | 4/1.0 | C major | C major (0.93, 1.0, 5) | C major | 1.60 |
| triads_100_Amin | 100 | 100.0 | +0.00% | 99.96 | −0.04% | 3.90 | 0 | 0.005 | 4/1.0 | A minor | A minor (0.93, 1.0, 5) | A minor | 1.61 |
| triads_100_F#maj | 100 | 100.0 | −0.00% | 100.0 | −0.00% | 3.93 | 0 | 0.002 | 4/1.0 | F# major | F# major (0.92, 1.0, 5) | F# major | 1.60 |
| triads_100_Ebmin | 100 | 100.01 | +0.01% | 99.96 | −0.04% | 3.86 | 0 | 0.002 | 4/1.0 | Eb minor | Eb minor (0.93, 1.0, 5) | Eb minor | 1.60 |
| short_25_120_Cmaj | 120 | 120.0 | +0.00% | 119.99 | −0.01% | 3.67 | 0 | 0.000 | 4/1.0 | C major | C major (0.91, 1.0, 2) | C major | 0.55 |
| short_5_120_Cmaj | 120 | 120.0 | +0.00% | 120.0 | −0.00% | 0.00 | 0 | null | 4/1.0 | C major | C major (0.95, **null**, 1) | C major | 0.13 |
| splice_120_135 | — | 127.21 | — | 127.13 | — | 3.54 | 0 | **0.052** | 4/1.0 | C major | C major (0.92, null, 1) | C major | 0.38 |
| pink_noise_60 | — | **null** | — | 118.06 | — | **0.01** | 0 | null | —/— | — | G minor (0.14, 0.6, 5) | C minor | 1.63 |
| silence_60 | — | null | — | null | — | null | 0 | null | —/— | — | — | — | 0.00 |

Tempo on non-octave fixtures: worst `t_bt` error 0.04%, worst `t_es` 1.0% (the phase-jump fixture; Essentia's ticks straddle the jump). Keys: 22/22 exact on synthetic material (S-KEY and edma).

## GiantSteps Key smoke (read-only, first 60 previews by file name; EDM, ~2 min, mp3)

53 have a usable major/minor label; the rest are `X | Y` or `other`, which were skipped. These are secondary evidence and are never used in the gate.

| Metric | Value |
|---|---|
| S-KEY exact | 38/53 (72%) |
| Essentia edma exact | 31/53 (58%) |
| Models agree | 35 (28 correct) |
| "Key-green candidates" (agree, margin ≥ 0.08, vote ≥ 0.6) | 27, **3 wrong (11%)**: Ab major→C minor, G minor→C minor, B minor→D major (relative, margin 0.82) |
| BPM relation bt vs es | same 46, different 10, octave 2, third 1, null 1 |
| c_es median | 2.51 |
| Time per 2-min track | median 3.04 s, max 3.77 s |

## Findings for the leader (R1)

1. **Both estimators agree on the wrong octave at 171.43 BPM** (85.72 vs 85.71). `bpm_rel = same` → B-G3 passes, so with no metadata this click track would score BPM **green and wrong**. If `click_171.43` goes into the G5 synthetic gate, G5 fails. `halftime_170` (kick every second beat) does the same, but its truth is debatable. F4 reports what the models give and does not correct octaves (spec). F5 and F11 need to choose: a tempo-range prior, an octave guard, or relabelling the fixture.
2. **Key "green" on GiantSteps: 3 of 27 wrong** (11%, n is small and the labels are noisy). When both models agree on a relative or fifth key, nothing in the signals catches it. This is input for the F11 calibration, not something F4 can fix.
3. **Pink noise:** S-KEY margin 0.14, vote 0.60 (K-G3 and K-G4 both pass). Only the S-KEY vs edma disagreement (`fifth` → yellow) and the BPM side (`t_bt` null, `c_es` 0.01) block green. The test plan's K09 expectation (margin < 0.08 or vote < 0.6) does **not** hold.
4. **A tempo splice (120 → 135) is not a phase jump** under the 0.35 split rule, because an 11% IBI change is below the threshold. `drift` catches it instead (0.052 > `drift_red` 0.05 → `DRIFT_SEVERE`). The test plan's J01 expectation (`phase_jumps ≥ 1`) contradicts the spec rule. Tests follow the spec and the separate `phasejump` fixture covers the split.
