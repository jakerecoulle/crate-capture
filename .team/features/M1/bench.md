# M1 bench (2026-12-22, after the octave ruling)

No sound, no Live, port 47911 (never 47823). Generated mono 48 kHz buffers: 220 Hz bed + Hann clicks, the bar's
downbeat accented (0.9 vs 0.45), known first-downbeat offset. Region 10–50 s of a 70 s buffer (40 s clip.wav).

```
cd service && uv run --frozen python tests/integration/pipeline/bench_m1.py --real
```

### fake click models (exact onsets)

| case | level | name | reasons | loop | bars | start err ms | beat-phase err ms | loop-end err ms | max bar-line err ms | s |
|---|---|---|---|---|---|---|---|---|---|
| click_90 | yellow | `90 BPM (or 180)` | OCTAVE_AMBIGUOUS | True | 8 | 0.45 | 0.45 | 0.45 | 0.45 | 0.8 |
| click_100 | green | `100 BPM` | - | True | 16 | 0.45 | 0.45 | 0.45 | 0.45 | 0.2 |
| click_120 | green | `120 BPM` | - | True | 16 | 0.45 | 0.45 | 0.45 | 0.45 | 0.2 |
| click_174 | green | `174 BPM` | - | True | 16 | 0.47 | 0.47 | 0.47 | 0.47 | 0.2 |
| click_120_34 | green | `120 BPM` | - | True | 16 | 0.45 | 0.45 | 0.45 | 0.45 | 0.2 |
| click_120_short | yellow | `120 BPM?` | AUDIO_SHORT | False | - | 0.45 | 0.45 | - | 0.45 | 0.1 |

### real models (Beat This final0 + Essentia; key computed, not used)

| case | level | name | reasons | loop | bars | start err ms | beat-phase err ms | loop-end err ms | max bar-line err ms | s |
|---|---|---|---|---|---|---|---|---|---|
| click_90 | yellow | `90 BPM? (180)` | OCTAVE_AMBIGUOUS,PHASE_JUMPS,DOWNBEAT_UNRELIABLE | False | - | 2000.00 | 0.00 | - | 2000.00 | 5.4 |
| click_100 | yellow | `100 BPM?` | DOWNBEAT_UNRELIABLE | True | 16 | 600.00 | 0.00 | 599.44 | 600.00 | 2.0 |
| click_120 | yellow | `120 BPM?` | DOWNBEAT_UNRELIABLE | True | 16 | 500.00 | 0.00 | 500.16 | 500.16 | 2.1 |
| click_174 | yellow | `174 BPM?` | DOWNBEAT_UNRELIABLE | True | 16 | 689.65 | 0.01 | 689.08 | 689.65 | 2.4 |
| click_120_34 | yellow | `120 BPM?` | DOWNBEAT_UNRELIABLE | True | 16 | 500.00 | 0.00 | 7499.90 | 500.10 | 2.2 |
| click_120_short | yellow | `120 BPM?` | AUDIO_SHORT,DOWNBEAT_UNRELIABLE | False | - | 0.00 | 0.00 | - | 0.00 | 0.7 |

## Reading it
- **Fake click models (exact onsets):** every start, loop-end and bar line is within **0.47 ms** of the truth (gate: 1 ms). 16 bars (19.8 fit at 120, 21.7 at 174), rounded down to a power of two. 3/4 uses 3 beats per bar.
- **90 BPM (octave ruling):** yellow `OCTAVE_AMBIGUOUS` only → cropped to **8 bars** (even) on the 90 grid, named `90 BPM (or 180)`. The device picks 90 or 180 from the set tempo (tested in FakeLive at 120→90, 125→90, 130→180, 170→180, 60→90; the split is at 127.3 = 90·√2).
- **Non-octave doubt is not cropped:** a 24 s buffer (`AUDIO_SHORT`) is yellow and not looped, starting at the file start.
- **Real models (Beat This final0):** the tempo grid is exact (beat-phase error ≤ 0.01 ms). On synthetic clicks the **downbeat is not green**, so the name gets `?`, the loop starts on the first beat (1–2 beats early) and uses 4 beats per bar (3/4 becomes 4/4). Real 90: `OCTAVE_AMBIGUOUS + PHASE_JUMPS` → a non-octave doubt → **not cropped** (by the rule). Real music with drums should give a green downbeat; the Live check will confirm.
- Warm analysis takes 1.9–2.3 s per 40 s clip with the real models and 0.2 s with the fakes.

## Full local suite (CI is blocked by the GitHub billing limit; not retried)
| Suite | Result |
|---|---|
| service `pytest -m "not slow and not mac"` | **1905 passed**, 0 failed (35 deselected; after review fixes) |
| service `ruff check` + `ruff format --check` | clean (147 files) |
| device `node --test` (all) | **310 passed**, 0 failed |
| extension `vitest run` | **383 passed**, 2 skipped (26 files) |
| `make golden` | G1–G7 PASS (provisional; the pure scorer keeps key on and octave_crop off) |

One earlier service run had a load flake (`t44 kill_after_result`, while the real-model bench ran at the same time). It passes alone 2/2, and the clean rerun above is 0 failed. CI run 1 had a flaky `t81` that passes 3/3 locally.

New tests:
- `test_grid_fit.py`: 45 tests, including 3 hypothesis properties.
- `test_m1_grid_fit.py`: 8 tests.
- `test_m1_features_config.py`: 6 tests.
- `m1_grid_fit.test.mjs`: 17 tests.
- `key_off.test.mjs`: 4 tests.

## Live-run fixes (branch team/m1-live-fixes)
- **Uncut regions never start below 0.** Live refused `start_marker -0.45`, which gave WARP_FAILED on the 90 BPM click. The markers are now renumbered by whole bars: the anchor sits at beat `k·bpb`, the file start is at beat ≥ 0, and bar lines stay on the downbeat. FakeLive now refuses a negative start like Live does, and plan.mjs rejects `start_beat < 0`. A hypothesis property checks that no start or marker beat is ever negative.
- **Track name = clip name** unless Samplette confirms artist and title for the same video (`TrackInfo.confirmed`). Placeholder or timeline names are never used.
- Local totals after the fixes: device 310 passed, extension 383 passed (2 skipped), ruff clean, golden G1–G7 PASS. The service total is below.
- Service `pytest -m "not slow and not mac"`: **1911 passed**, 0 failed.
