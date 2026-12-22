# M1 bench (2026-12-22)

No sound, no Live, port 47911 (never 47823). Generated mono 48 kHz buffers: 220 Hz bed + Hann clicks, the bar's
downbeat accented (0.9 vs 0.45), known first-downbeat offset. Region 10–50 s of a 70 s buffer (40 s clip.wav).

```
cd service && uv run --frozen python tests/integration/pipeline/bench_m1.py --real
```

### fake click models (exact onsets)

| case | level | name | loop | bars | start err ms | beat-phase err ms | loop-end err ms | max bar-line err ms | s |
|---|---|---|---|---|---|---|---|---|---|
| click_90 | yellow | `90 BPM? (180)` | False | - | 0.45 | 0.45 | - | 0.45 | 0.7 |
| click_100 | green | `100 BPM` | True | 16 | 0.45 | 0.45 | 0.45 | 0.45 | 0.2 |
| click_120 | green | `120 BPM` | True | 16 | 0.45 | 0.45 | 0.45 | 0.45 | 0.2 |
| click_174 | green | `174 BPM` | True | 16 | 0.47 | 0.47 | 0.47 | 0.47 | 0.2 |
| click_120_34 | green | `120 BPM` | True | 16 | 0.45 | 0.45 | 0.45 | 0.45 | 0.2 |
| click_120_short | yellow | `120 BPM?` | False | - | 0.45 | 0.45 | - | 0.45 | 0.1 |

### real models (Beat This final0 + Essentia; key computed, not used)

| case | level | name | loop | bars | start err ms | beat-phase err ms | loop-end err ms | max bar-line err ms | s |
|---|---|---|---|---|---|---|---|---|---|
| click_90 | yellow | `90 BPM? (180)` | False | - | 2000.00 | 0.00 | - | 2000.00 | 5.1 |
| click_100 | yellow | `100 BPM?` | True | 16 | 600.00 | 0.00 | 599.44 | 600.00 | 1.9 |
| click_120 | yellow | `120 BPM?` | True | 16 | 500.00 | 0.00 | 500.16 | 500.16 | 1.9 |
| click_174 | yellow | `174 BPM?` | True | 16 | 689.65 | 0.01 | 689.08 | 689.65 | 1.9 |
| click_120_34 | yellow | `120 BPM?` | True | 16 | 500.00 | 0.00 | 7499.90 | 500.10 | 1.9 |
| click_120_short | yellow | `120 BPM?` | False | - | 0.00 | 0.00 | - | 0.00 | 0.6 |

## Reading it
- **Fake click models (exact onsets):** every start, loop-end and bar line within **0.47 ms** of the truth (gate: 1 ms). 16 bars (19.8 fit at 120, 21.7 at 174; rounded down to a power of two). 3/4 uses 3 beats per bar.
- **90 BPM is never green:** it is in F5's 68–97 octave band → yellow `OCTAVE_AMBIGUOUS`, `90 BPM? (180)`, **not cropped** (by R1, as designed). Same for the 24 s buffer (`AUDIO_SHORT`).
- **Real models (Beat This final0):** tempo grid exact (beat-phase error ≤ 0.01 ms) and BPM green, but on synthetic clicks the **downbeat is not green** (accents are not a meter to Beat This), so: name gets `?`, the loop starts at the first beat (1–2 beats before the accent), 4 beats per bar (3/4 becomes 4/4). Bar lines are on beats, not on the true downbeat. This is the M1 rule (crop on green BPM, bpb 4 when the downbeat is unsure); real music with drums should give a green downbeat — check in Live.
- Warm analysis 1.9–2.3 s per 40 s clip (real), 0.2 s (fake).

## Tests
| Suite | Result |
|---|---|
| `make test` (service, not slow/mac) | 1887 passed |
| `ruff check` + `ruff format --check` | clean |
| device `node --test` (all) | 303 passed |
| `make golden` | G1–G7 PASS (scorer default keeps key on; golden unchanged) |

New: `tests/unit/scoring/test_grid_fit.py` (37, incl. two hypothesis R1 properties), `tests/integration/pipeline/test_m1_grid_fit.py` (8, real pipeline + click WAVs, 1 ms), `tests/unit/api/test_m1_features_config.py`, `device/test/lom/m1_grid_fit.test.mjs` (11, Live readback within 1 ms), `device/test/ui/key_off.test.mjs` (4).
