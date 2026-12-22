# M1 review (peer, 2026-12-22): PR #115, `team/m1-grid-fit` @ a1b5c96

**Verdict (round 1): CHANGES REQUESTED. Round 2 (cb319fd): APPROVE, see the end.** The core is sound: green-only crop, pow2 bars, 3/4, order-safe region set, loud
`WARP_FAILED`, key off. But the octave-only crop can write a wrong grid that is cropped and looped (finding 1).

## Local runs (no CI, no sound, no Live)
| Suite | Result |
|---|---|
| service `pytest -m "not slow and not mac"` | 1896 passed, 35 deselected |
| service `ruff check` / `ruff format --check` | **2 errors (E501) + 1 file unformatted**: `tests/integration/pipeline/bench_m1.py` (bench.md says "clean") |
| device `node --test` | 317 passed |
| extension `vitest run` | 383 passed, 2 skipped |
| `make golden` | G1–G7 PASS (provisional) |
| Ableton user paths in diff or commits | none |

## Blocking

1. **Octave crop takes the low tempo from the other estimator, not from the grid (`warp.octave_pair`).** When the shown
   tempo is the upper octave (`EST_OCTAVE` / `META_OCTAVE`, not in the 70–95 band), `low` = the octave *candidate*
   (anything within `rel_tol` 2 % of half). The markers are then rescaled by `low / warp_bpm`, so the grid runs at the
   other estimator's tempo, not at Beat This' measured tempo. Reproduced with `scoring_build.run(sig(t_bt=170, t_es=83.5),
   clip_len_s=40, octave_crop=True, key_enabled=False)`: reasons `[EST_OCTAVE]`, name `83.5 BPM (or 167)`, looped
   8 bars, grid **83.5 BPM** while the audio is 85 (= 170/2). 32 beats at 83.5 instead of 85 puts the loop end about
   **0.4 s (0.56 beat) late**, and the grid drifts across the loop. That is a cropped, looped, wrong grid (R1). The
   name is also off (`(or 167)` for a 170 track). The same happens for `t_es` = 84, 86 and so on. The current test
   (`test_octave_doubt_from_estimators_uses_the_lower_one`) only uses an exact 85/170 pair, so it misses this.
   *Fix:* `low = warp_bpm / 2` when the candidate is below, else `warp_bpm` (the grid tempo always comes from
   `m·A`), so `f` is exactly 0.5 or 1. Add a test with a candidate a few percent off the exact octave.

2. **`result.bpm.warp_bpm` no longer matches the markers on an upper-octave octave crop, which breaks Apply's ×2 / ÷2.**
   In the case above, `bpm.warp_bpm` = 170 but the markers are at 85 (the T12 invariant in the `warp.py` docstring
   no longer holds). `ui.planApply` takes `overrideBase()` = `bpm.warp_bpm` and also scales the (already halved)
   markers. "Half" then gives the name `85 BPM ?` with a **42.5 BPM** grid, and "double" gives `340 BPM ?` with a
   170 grid. *Fix:* after rescaling, report the tempo the markers carry (set `bpm.warp_bpm` = `low`, or add a
   `warp.region.octave`-aware base in `overrideBase`). Add a ui test: Apply ×2 / ÷2 on an octave-crop result.

3. **Lint fails** on `service/tests/integration/pipeline/bench_m1.py` (E501 at lines 34 and 69, plus ruff format).
   CI's ruff step will go red on the next code push, which wastes a budgeted run. Run `ruff format` and wrap the lines.

## Should fix

4. **Crops on an unsure downbeat.** With BPM green and the downbeat not green, the clip is still looped from the
   *first beat* with an assumed 4/4. The bench shows real models do this on every click case. On 3/4 material that
   gives a 64-beat loop (21⅓ bars; the bench's loop-end error is 7.5 s), and on 4/4 it can start 1–3 beats off the
   bar. The `?` does flag it, but the charter MVP says "whole bars starting at the first downbeat", and a wrong bar
   phase that loops cleanly *looks* right. Ask the leader whether a non-green downbeat should crop. If yes, keep it
   and note it in the charter. Otherwise, gate the crop on the downbeat too (`db_green`).
5. **Missing tests for a downbeat near the clip end.** Checked by hand: with less than one bar after the anchor, a
   green clip goes uncut (`looping: false`, start −0.82 beat), and with exactly one bar it crops 1 bar. No
   score-level or FakeLive test covers either. Add one for each, including the octave case with only one lower-octave
   bar (the score-level test exists, the device one doesn't).
6. **Golden doesn't gate the shipped config.** `make golden` scores with the pure defaults (`key_enabled=True`,
   `octave_crop=False`). The service runs `key=false, octave_crop=True`. At minimum, add a G6-style check that
   validates every snapshot under the service context (schema-valid result and region invariants), so a regression in
   the MVP path can't pass the gate.
7. **Octave chosen, crop impossible:** if `octave_only` but `grid_fit(even=True)` returns None, the markers are still
   rescaled to `low` and the name is `90 BPM (or 180)`, but `region` has no `octave`. So the device never picks the
   set's octave and always warps at low. That is safe (not looped), but it is inconsistent with the cropped case.
   Either keep the octave pick for uncut clips or document it.
8. **Apply never sets the region.** `planApply` (mode apply) sends no `set_clip_region` and ignores `region.octave`.
   An Apply on an M1 clip keeps whatever loop Live has. That is fine for the MVP (insert only, by guard), but say so
   in `live-check.md` so the leader doesn't expect a re-crop on Apply.

## Nits
9. `ScoreContext`: the `prefer_pow2` docstring sits under `octave_crop` (two string literals in a row). Move it up.
10. `naming.is_flagged` (service) is unused. Use it in `clip_name` or drop it.
11. `OCTAVE_FLAG` is defined twice (service regex, device regex). Add one shared fixture test so they can't drift.

## Checked, OK
- Crop only on green BPM or octave-only doubt (`octave_only` = yellow and reasons ⊆ {OCTAVE_AMBIGUOUS, EST_OCTAVE,
  META_OCTAVE}). The property tests cover non-octave doubt, never looping.
- 4/4 and 3/4 bar maths, pow2 floor, end ≤ audio (property). The middle marker is dropped near the end. The region
  end is ≤ the last marker (plan.mjs).
- Device octave choice: log-nearest to the set tempo (split at 90·√2). Every beat time doubles (markers and region),
  and the readback uses the doubled values. Region set only on owned insert clips; at most one; after the markers.
  Readback misses are `WARP_FAILED`.
- Key off: excluded from the level and colour, the name, the payload reasons, panel lines and buttons, and Apply
  overrides. `features.key = true` restores it, and the analysis cache key includes the flag. The extension never
  showed key.
- Names: `120 BPM`, `120 BPM?`, `90 BPM (or 180)`, `90 BPM? (or 180)`, `?? BPM !`. `(or N)` counts as the flag in
  both the service and the device.

## Author response (2026-12-22)
1. **Fixed.** `octave_pair` returns exact ×1 / ×0.5 of the beat-grid tempo `m·A`. Beat This' least-squares slope is used, not the median IBI, which spec §4.2 forbids because of the +2.9% frame bias. The other estimator only picks the direction. If any candidate is not `same`/`octave` to the grid within 2%, there is no crop. Tests: `test_octave_crop_uses_the_grid_half_not_the_other_estimator` (ES 83.5/84/85/86/86.6, loop end ≤ 5 ms, name `85 BPM (or 170)`) and `test_octave_candidate_more_than_tolerance_off_is_not_cropped`.
2. **Fixed.** `ui.overrideBase` uses `warp.region.octave.low`, which is the tempo the markers carry. Test: `M1 octave crop: Apply x2 / /2 name and grid agree` (×2 → 180, ÷2 → 45).
3. **Fixed.** bench_m1.py lines are wrapped; ruff check/format are clean.
4. **Argued (leader call).** The leader's M1 spec says "Use beats_per_bar from the downbeat result, or 4 if it isn't green", so an unsure downbeat crops on purpose and is flagged `?`. Left as is for the leader to confirm after the Live run.
5. **Fixed (score level).** `test_downbeat_near_the_clip_end` covers 0.9 bar (uncut) and 1 bar (crops 1). The octave case with one lower bar is covered at score level. There is no FakeLive test for it yet.
6. **Deferred to a follow-up.** A golden pass under the service context is a gate change and needs a quality/leader decision.
7. **Fixed.** An uncut octave clip carries `region.octave` too, so the device still warps at the octave nearest the set. Test: `test_octave_doubt_too_short_to_crop_still_carries_the_octave`.
8. **Argued.** Apply edits only name/colour/warp of a user's own clip (§5 guardrail). It never crops a clip the user owns. Out of scope for M1.

## Re-review round 2 (peer, cb319fd): **APPROVE**
- **B1 verified.** I tried to break the grid-tempo rule with BT/ES = 170/83.5, 170/86.6, 174/86, 88/175, 89.3/178,
  140/280, 90/90, 93/93 in 3/4, 170/113 (third), at 40 s and at 5.4 s. Every warp grid is exactly BT or BT/2, never
  the other estimator, and the name matches the grid (`85 BPM (or 170)` for 170/83.5). Octave crops always have even
  bars. The third case is not octave-only, so it is not cropped. Short octave clips stay uncut but carry `region.octave`.
- **B2 verified.** `overrideBase` comes from `region.octave.low`, the tempo the markers carry, and a ui test covers it.
  Leftover: `result.bpm.warp_bpm` still reports BT (170) on an upper-octave crop. The UI no longer depends on it,
  but anything else that reads `bpm.warp_bpm` as the marker tempo would be wrong. Logged as a follow-up, not blocking.
- **B3 verified.** ruff check and format are clean.
- I accept 4 and 8 as argued (leader call on the unsure-downbeat crop, after the Live run). I accept 6 as a deferred
  follow-up.
- Local: service 1905 passed (35 deselected), device 318 passed, golden G1–G7 PASS. There is no extension diff since
  round 1, so I didn't re-run it. No CI, no sound, no Live.
