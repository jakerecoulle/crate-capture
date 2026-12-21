# F2 review: Live op-executor + self-test

Reviewer: peer developer. Branch `team/f2-live-executor` (HEAD 7f196a6). Date 2026-12-20.

## What I ran
- `cd device && node --test` → 74 pass, 0 fail (~9.6 s).
- `python3 -m unittest discover -s device/test/lom -p 'test_*.py'` → 10 pass.
- Read `git diff main...HEAD -- device/`, plan, bench, test-plan, SELFTEST.md, docs/live-api-notes.md.
- Read the untracked, git-ignored `device/selftest-results.log`. It is the leader's real Live 12.4.16 run (2026-12-21T05:54Z): `pass=0 fail=4`. I did not drive Live.

## Verdict: **CHANGES**

The structure and guardrails are good. But in real Live every insert fails, and the unit tests pass only because FakeLom models Live's marker floor incorrectly. The author is already fixing the tail marker (per the leader), so the branch will change. Re-review after that.

## Blocker
None beyond the majors below. M1 alone blocks acceptance until a re-run of SELFTEST passes.

## Major

**M1. Live keeps a tail marker 1/32 beat after the last marker, and reconcile cannot remove it, so every insert gives `WARP_FAILED`.**
- **Where:** `device/src/live/lom.js:454-460` (`markers_equal_plan`) and `lom.js:313-353` (`reconcile`).
- **Evidence from the log:**
  - green: `EXTRA_MARKER [32.03125b@16.2661s]`
  - yellow: `[32.03125b@21.1658s]`
  - red: `[31.03125b@18.6344s]`, with all 32 planned markers present.
  - Each tail marker sits at Live's guessed tempo (≈116 BPM for the 120 BPM file).
- **Failure:**
  1. `markFailed` turns every clip red with ` !`.
  2. F8 then acks every capture `failed`, so every capture raises an `insert_failed` alert.
- **Fix:**
  - Model the tail marker. Either exclude exactly one marker at `last_planned.beat + 1/32` from the equality check (it only affects audio after the last planned beat), or ask the leader to amend the "equals the plan" clarification.
  - Make FakeLom's tail marker unremovable (`device/test/lom/fake_lom.mjs:80`, `:185-186`).
  - Add a replay test of this log.
  - Document the rule in `docs/live-api-notes.md`.

**M2. The `color_index` per level is never recorded. m6 reads 14,14,14.**
- **Where:** `lom.js:728` logs `RECORD` from the readback taken after `markFailed` has already recoloured the clip red (`lom.js:495`). The log shows the green clip with "color 16725558 (set 4047616)", which is the red colour.
- **Effect:** `COLOR_INDEX` (`lom.js:46`) stays `null`, so the colour check in readback (`lom.js:448`) never runs in production.
- **Fix:** capture `color_index` right after `set_clip_color`, before any failure marking, and have m6 use that value. Otherwise a single warp failure hides the snapped index again.

**M3. A failed insert that is redelivered is reported `duplicate`, which masks the failure.**
- **Where:** `lom.js:356-366` and `lom.js:530`. Spec §5 says the service allows a redeliver after `WARP_FAILED`.
- **Scenario:**
  1. The first delivery leaves a red `... !` clip and acks `failed`.
  2. On redelivery, `find_clip_by_path` finds that clip and returns `duplicate`.
  3. The capture state becomes `inserted` (§3.3), and the failure is gone.
- **The opposite case:** a `? capture failed` track has no clip, so each redelivery adds another red track.
- **Fix:** `plainReadback` should run the checks, or at least flag a failed clip (name ends ` !`, or red), so F8 can ack `failed` again. Coordinate with F8 and F6.

**M4. Marker-set equality is only enforced when `remove_existing_warp_markers` is in the op list.**
- **Where:** `lom.js:318` and `lom.js:454` gate on `ex.replace`. `validate` (`lom.js:162-211`) does not require that op when markers are planned. `device/test/lom/lom.test.mjs:353` codifies this as correct.
- **Scenario:** an F8 plan without that op keeps Live's auto markers. Readback still passes and acks `inserted` at Live's guessed tempo, which is the S2 bug accepted silently. This contradicts the Wave 1 clarification.
- **Fix:** in insert mode, require `remove_existing_warp_markers` before any `add_warp_marker`, or always check equality.

**M5. The tests prove FakeLom, not Live.**
- The 500/500 reconcile property test (`device/test/lom/reconcile.property.test.mjs`) and the FakeLom self-test ALL PASS both run against a floor rule that real Live contradicts (M1). The bench claim "converges in ≤ 4 rounds" is false in Live.
- After the fix, SELFTEST must be re-run in a **fresh** 3-track set. The log shows `tracks=41`, so it ran in an existing set, and 3 red test tracks may remain there.

## Minor
- **m1.** `validate` (`lom.js:162-211`) does not enforce op order: `set_warping` before the markers, and `remove_existing` before the adds. A late `remove_existing` deletes the planned markers, and only the readback retry rescues them.
- **m2.** `guard` (`lom.js:243`) trusts the declared role `"song"` for `create_audio_track` and does not check `obj.id`.
- **m3.** A `CLIP_CREATE_FAILED` result carries no readback (`lom.js:517`). Add the track id and name so F8 can report the `? capture failed` track.
- **m4.** `docs/live-api-notes.md` is stale in two places:
  - It says ack codes are lowercase, but main uses UPPER_SNAKE (8cf0c2d).
  - It says `clip_mode=exact`, but the design says `region`.
- **m5.** `RECONCILE_ROUNDS = 6` (`lom.js:42`), but the docs say "at most 4".

## Checked and fine
- **Guardrails (T14):**
  - Every Live write goes through `mutCall`/`mutSet` (`lom.js:240-266`). A grep finds no other `.call` or `.set` apart from the read-only `live_app` version calls.
  - Writes are limited to the owned track and clip ids.
  - There is no delete, save, tempo or transport call, and no `clear_warp_markers`.
  - The new track is found by an id diff that must yield exactly one track.
  - Tests: U05, U06, U07.
- **Whitelist and validation:** they run before any LOM call (zero calls). The apply mode rules and `NEEDS_CONFIRM` work.
- **`? capture failed` path:** the track is kept, named, and coloured red (U15/U16; `lom.js:478-489`).
- **Deferred execution:** requests run in a `Task`, through a serial queue.

## Author response (2026-12-21)
- **M1 fixed.** Exactly one tail marker at `last_planned.beat + 1/32` (±1e-6) is ignored by reconcile and readback, and reported as `readback.tail_marker`. Any other leftover is still `EXTRA_MARKER`. The fixtures' last marker now sits at the file end (extrapolated at the measured tempo), so the tail plays no audio. Documented in live-api-notes; tests `TAIL:*`, including a replay of the Live log.
- **M2 fixed.** `color_index` is read right after `set_clip_color` and returned as `color_index_set`. RECORD and m6 use it, per fixture. Test `M2:`.
- **M3 fixed.** `find_clip_by_path` verifies the found clip against the op list's expectations. It reports `duplicate` only if they match; otherwise `failed` with `PREVIOUS_INSERT_FAILED`, with no edit and no new track (I1 holds). Known gap, documented: a `? capture failed` track has no clip, so redelivering an unloadable file adds another red track. F8/F6 may cap redeliveries.
- **M4 fixed.** Equality is always checked when markers are planned. `validate` requires `set_warping` and `remove_existing_warp_markers` before the first add (this also covers m1). The test that asserted the old behaviour is replaced.
- **M5 fixed.** FakeLom now has the tail, the 2-reported-marker floor and no-op adds on an occupied beat, with one test each. The self-test test uses a 41-track set. SELFTEST.md asks for a fresh set (any track count).
- m1 fixed (see M4). m3 fixed (`track_id`, `track_name` on `CLIP_CREATE_FAILED`). m4 fixed (casing note removed: main is UPPER; `clip_mode=region`). m5 fixed (docs say 6 rounds max, 2 observed in FakeLom).
- m2 argued: LiveAPI exposes no stable id for `live_set` across engines to compare against. The role check plus the before/after id diff (exactly one new track) is the effective guard.

## Re-review (2026-12-21, commits 2adc176 + d5a00b2)

**Verdict: APPROVE**

What I checked:
- `node --test` in `device/`: 87/87 pass. Python unittests: 10/10 pass.
- `git diff 2950a6b..HEAD`.
- The Live 12.4.16 logs `st2.txt` (pass=28, fail=0) and `st3.txt` (7/7 duplicates; m6 gives 19, 59, 14).

| # | Status | Evidence |
|---|---|---|
| M1 tail marker | Resolved | `isTail`/`unmatched` in `lom.js` ignore exactly one marker at `last + 1/32`. In Live, `markers_equal_plan` passes for all 3 fixtures, and `tail_marker` is reported. |
| M2 `color_index` | Resolved | `set_clip_color` stores `color_index_set` before any failure marking. `COLOR_INDEX` = 19/59/14, and readback checks it (`color_index` passes in st2). |
| M3 duplicate masking | Resolved | The found clip is verified with `readback`. A mismatch gives `PREVIOUS_INSERT_FAILED`, with no edit. The gap for a clip-less `? capture failed` track is documented. |
| M4 equality only with replace | Resolved | `validate` requires `set_warping` and `remove_existing_warp_markers` before the first add, and equality is now always checked. |
| M5 FakeLom vs Live | Resolved | FakeLom now models the tail and the 2-reported-marker floor. A replay test covers the first Live log, and the real SELFTEST passes. |
| m1, m3, m4, m5 | Resolved | — |
| m2 | Argument accepted | The id diff (exactly one new track) is the effective guard. |

New minors (non-blocking; follow-ups):
- **n1.** The tail segment plays at Live's guessed tempo. It is harmless only when the plan's last marker sits at the file end, which is how the fixtures now do it. Nothing enforces this for production plans.
  - Add a note to F5/F8: the last marker goes at `clip.wav` end, or `validate` warns when it does not.
- **n2.** `PREVIOUS_INSERT_FAILED` also fires if the user renames or recolours a successfully inserted clip before a crash-redelivery. Rare, and loud rather than wrong. F8 should map the code, and the ack error-code list should include it.
- **n3.** For acceptance, not this merge: SELFTEST rows 7–9 (8 bars by ear at 120/97, new set at 97) are still pending with the user. Both Live runs used the 41-track set, not a fresh one.
