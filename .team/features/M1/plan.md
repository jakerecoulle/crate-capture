# M1: grid-fit + BPM-only MVP — plan

Branch `team/m1-grid-fit` = main + F12 + F14 (merged locally; re-merge main when they land).

## Behaviour
| Case | Name | Warp markers | Loop / start / end |
|---|---|---|---|
| BPM green | `120 BPM` (`120 BPM?` if downbeat not green) | `(0, anchor)`, `(E, anchor + bars·bar_s)`, `(B_L, clip_len)` | looping on, start = loop start = beat 0, end = loop end = `E = bars·bpb` |
| BPM yellow/red, markers | unchanged R1 rules (`120 BPM? (240)`) | unchanged (grid or per-beat) | looping **off**, start = beat at sample 0 (≤ 0), end = last marker (file end): nothing cut |
| no warp | unchanged | none | looping off, markers untouched |

- `bpb` = `signals.downbeat.beats_per_bar` if downbeat green, else 4. `bar_s = bpb·60/warp_bpm`.
- `kmax = floor((clip_len − anchor)/bar_s)`; `bars` = largest power of two ≤ `kmax` (`grid.prefer_pow2`, default on). `kmax < 1` → no crop (looping off).
  *Interpretation:* "largest whole number that fits, prefer powers of two" = cap at `kmax`, round down to a power of two. With the flag off, `bars = kmax`.
- **Leader ruling (2026-12-22): octave-only doubt still crops.** BPM yellow with reasons ⊆ {OCTAVE_AMBIGUOUS, EST_OCTAVE, META_OCTAVE}: crop on the lower octave's bars, even count (pow2 ≥ 2), markers written at the lower tempo, `region.octave = {low, high}`; lom.js reads the set tempo and doubles every beat time when `high` is nearer (by ratio). Name `90 BPM (or 180)` (`90 BPM? (or 180)` if the downbeat is unsure), clip stays yellow; `(or N)` counts as the non-green flag. Any other BPM doubt: no crop. `ScoreContext.octave_crop` (pure default off; the service sets it on).
- Middle marker dropped if it is within `max(¼ beat, 10 ms)` of the clip end (end marker already on the same line). Always ≥ 2 markers.
- Clip level = worst(BPM, downbeat, system) when `features.key = false`. Key is still computed (signals) and kept in `result.key` with `enabled: false`; never in the name, level, payload reasons or the device UI.

## Files
- `service/src/crate_capture/scoring/warp.py`: `grid_fit(*, warp_bpm, anchor_s, clip_len_s, beats_per_bar, prefer_pow2) -> (bars, end_beat, end_s) | None`; `region_for(warp, *, bpm_green, ...) -> dict`; `warp_for(..., crop: dict | None)`.
- `scoring/score.py`: `ScoreContext.key_enabled: bool = True` (pure default kept for golden), `ScoreContext.prefer_pow2`; level/name/key `enabled`; `warp.region`.
- `scoring/naming.py`: `clip_name(bpm, key | None, ...)`; `failed_new_clip_name(key_enabled)`.
- `config.py`: `[features] key = false` → `Config.features_key`; `pipeline.py` passes it to every `ScoreContext`.
- `events.py insert_payload`: skip key reasons when `key.enabled is False`.
- `contracts/schemas/common.v1.json`: optional `warp.region {looping, start_beat?, end_beat?, bars?, beats_per_bar?, cropped}`.
- `device/src/node/plan.mjs`: validate `warp.region`; emit `["set_clip_region", "$clip", {looping, start_beat?, end_beat?}]` after the markers.
- `device/src/live/lom.js`: whitelist `set_clip_region` (insert only, owned clip); order-safe pair sets (loop_end/loop_start, end_marker/start_marker); readback checks looping/loop/start/end (1e-4 beat), failure = `WARP_FAILED`; duplicate check includes it.
- `device/src/node/ui.mjs`: `keyOn(result)`; hide key lines/buttons, confirm = BPM only, Apply override name without key part.
- `device/test/lom/fake_lom.mjs`: model looping/loop_start/loop_end/start_marker/end_marker with Live's order constraint (bad order is ignored).

## Tests
- Service unit `tests/unit/scoring/test_grid_fit.py`: bars math (pow2, kmax, 3/4), markers, region; R1: non-green BPM never loops (property over levels); bar count never exceeds audio and is maximal pow2 (property); name has no key; key disabled → key reasons never change level.
- Service integration `tests/integration/pipeline/test_m1_grid_fit.py`: generated accented click WAVs at 90/120/174 BPM, known downbeat offset, fake click models → `capture.insert` payload; markers/loop within 1 ms of the true downbeats; writes device fixtures.
- Device `device/test/lom/m1_grid_fit.test.mjs`: those payloads → plan.mjs → lom.js on FakeLive; readback markers, looping, start/end/loop within 1 ms; non-green → looping 0, start at file start; a bad region order in Live is caught.

## Bench
`service/tests/integration/pipeline/bench_m1.py`: 90/120/174 BPM (+3/4 case, short case, drift case) through the fake-model pipeline and, when final0 is fetched, the real Beat This; report bars, marker error (ms), loop end error. No sound, no Live, no port 47823.
