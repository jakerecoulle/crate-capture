# Live API notes (device)

Measured in Live 12.4.16 with Max 9.1.5 on macOS (S2, 2026-12-20), plus F2 design decisions.
Items marked **[SELFTEST]** are confirmed only when the F2 self-test runs in Live.

## Engine
- **Chosen: `v8`** (`[v8 lom.js v8]`). `lom.js` is ES5, so it also loads in legacy `js`. The device keeps a `[js lom.js js]` instance, reachable only over OSC (`/lomjs`), for parity checks.
- Why: both engines passed every S2 check. `v8` also accepts form A of `add_warp_marker`, and it is the Max 9 default. Production code uses form B only, so both engines run the same calls.

## `add_warp_marker`
| Form | v8 | js |
|---|---|---|
| A: object `{beat_time, sample_time}` | works | no marker |
| **B: one JSON string `'{"beat_time":b,"sample_time":s}'`** (used) | works | works |
| C: array holding one JSON string | works | works |
| D: `dictionary <name>` | no marker | no marker |
| E: key/value atoms | no marker | no marker |
| F: two floats | no marker | no marker |

- `sample_time` is in **seconds**. A value given in samples is out of range and is rejected silently.
- A marker added in the same tick as `warping = 1` lands; `warping` reads back 1 immediately. The executor still re-reads `warping` every 100 ms for up to 1 s (`WARP_TIMEOUT`).
- Calls that fail print only to the Max console, never to the log file or the outlet. When a readback fails, also check the console.

## Warp markers: what Live does to a fresh clip
- `create_audio_clip` gives the clip auto markers at a guessed tempo: `(0 @ 0)` and `(B @ file end)`. In S2, `B` was 32 for both fixtures, so Live read the 120 BPM file as 116.4 BPM and the 93 BPM file as 90.8.
- **Tail pseudo-marker** (F2 SELFTEST, 2026-12-21): `warp_markers` always reports one more marker exactly **1/32 beat after the last real marker**, spaced at Live's own guessed tempo, for example `32.03125b@16.2661s` after `32b@16.25s`. It cannot be removed and it moves with the last marker. It sets the tempo of the audio after the last marker. So:
  - The plan's **last marker sits at the end of the file**: beat `(len − anchor)/P` at sample `len`, extrapolated at the measured tempo. No audible audio then plays at Live's guessed tempo. F5's §4.5 marker rule should adopt this; the fixtures already do.
  - Readback and reconcile ignore **exactly one** marker at `last_planned.beat + 1/32` (±1e-6 beat). It is reported as `readback.tail_marker`. Any other unplanned marker is still `EXTRA_MARKER`.
- **`remove_warp_marker` never takes a clip below 2 reported markers** (1 real marker plus the tail). Removing all three removed only the first. This happened in both clears and in both engines.
- **`add_warp_marker` on a beat that already holds a marker is a no-op.** This is why S2 failed: the planned `(32 @ 16.25)` collided with Live's `(32 @ 16.75)`, and Live's guessed tempo stayed.
- So the executor does not "clear, then add". `remove_existing_warp_markers` removes what Live allows (one marker at a time, never `clear_warp_markers`, T14). Then, after the `add_warp_marker` ops, it **reconciles**:
  1. Add every missing planned marker whose beat is free.
  2. Remove every unplanned marker, starting with the ones that sit on a planned beat.
  3. Repeat. If it gets stuck at the 2-marker floor, it adds a helper marker halfway between the first two markers, then removes it once the plan is in.
  The loop runs at most 6 rounds (`RECONCILE_ROUNDS`). On FakeLom, with the tail modelled, it converges in at most 2 rounds over 500 random clips. **[SELFTEST]**
- Readback requires the marker set to **equal** the plan, apart from the tail (beat ±1e-6, time ±2 ms). It checks this whenever markers are planned. `validate` requires `set_warping` and `remove_existing_warp_markers` before the first `add_warp_marker`. A leftover marker gives `WARP_FAILED` with `EXTRA_MARKER`. The clip is then named with ` !` and coloured red.
- Plans need **at least 2 markers** (`MARKERS_LT_2`); otherwise Live's end marker keeps the guessed tempo.
- Audio before beat 0 is fine: beat 0 sat 0.25 s and 0.5 s into the file and it worked. **`clip_mode=region` (the exact user region) stays; `aligned` is not used.**

## Colours
- Live snaps an RGB `color` to its palette and exposes `color_index`. S2 recorded `0x3AD13A → 61` and `0xFFB000 → 59` (not the spec colours).
- Spec colours, measured in Live 12.4.16 (v8, SELFTEST 2026-12-21): green `0x3DC300` → **19**, yellow `0xFFE600` → **59**, red `0xFF3636` → **14**. They are distinct (m6) and set in `COLOR_INDEX` in `lom.js`, so readback now checks them.
- The executor reads `color_index` right after `set_clip_color` and returns it as `color_index_set`, before any failure marking can recolour the clip. The self-test's `RECORD` lines and the m6 check use that value.
- If Live's palette ever changes, re-run the self-test and copy its three `RECORD … color_index=N` lines into `COLOR_INDEX` and into this table.
- Only the clip gets the level colour. The track keeps Live's default colour, except a failed insert with no clip: that track is named `? capture failed` and coloured red.

## Devices and files
- In Live, `this.patcher.filepath` is the device **folder**, not the `.amxd` file (in Max it is the file). `deviceDir()` handles both.
- **Never hand-write a `"project"` block in an `.amxd`.** It crashed Live with SIGSEGV in `project_deserialize_searchpath`. `m1_insert.py build` writes none, and a unit test checks that.
- `.amxd` container: `ampf`, u32 4, `aaaa`, `meta`, u32 4, u32 0, `ptch`, u32 len, then the patcher JSON ending in `\n\0`.
- The script is loaded from **next to the device**: `build` copies `src/live/lom.js` to `device/lom.js` (git-ignored). S2 proved that a script next to the device loads. Loading from `src/live/` (a subfolder) is unverified in Live.
- `find_clip_by_path` dedupes **only on a previous success**. The found clip is checked like a readback: the name, file path, warping and markers derived from the op list. If it passes, the result is `duplicate`. If not (a red `!` clip left by a failed attempt, or different markers), the result is `failed` with `PREVIOUS_INSERT_FAILED`; the clip is not edited and no second track is made. The user deletes that track, then redelivers. Known gap: a `? capture failed` track (no clip) is not found by path, so each redelivery of a capture whose file cannot load adds another red track.
- `find_clip_by_path` compares `file_path` strings exactly, with no realpath. Symlinks and case variants count as different files. Paths come from the service, which always writes the same canonical path. Only session clip slots are scanned, not arrangement clips.

## Threading
- Ops never run inside the caller's stack. `exec` queues the request and a `Task` runs it, so an `exec` sent from an observer callback is safe. Live refuses changes made from notifications.
- Requests run one at a time, in order. Two requests for the same path give `inserted` and then `duplicate`.

## Executor contract (for F8 / F14)
- In: `exec <json>`, where the JSON is `{"id","mode":"insert"|"apply","confirm_replace"?,"ops":[...]}`.
- Out: `/lom/result <json>`, which is `{id,status:"inserted|duplicate|failed|applied",error?:{code,message},readback,stats,timing_ms,engine,version}`.
- Error codes: `OP_NOT_ALLOWED`, `INVALID_OPS`, `MARKERS_LT_2`, `BAD_JSON`, `NO_LIVEAPI`, `TRACK_CREATE_FAILED`, `CLIP_CREATE_FAILED` (the result's readback carries `track_id` and `track_name`), `PREVIOUS_INSERT_FAILED`, `WARP_TIMEOUT`, `WARP_FAILED`, `READBACK_MISMATCH`, `GUARDRAIL`, `NO_CLIP`, `NOT_AUDIO`, `NEEDS_CONFIRM`, `OP_FAILED`.
- The golden op list for an insert is in `device/fixtures/manifest.json` (`request.ops`). The F0 contracts were not merged when F2 was written, so this follows spec §5. Re-check it against `contracts/` when F0 lands.
- F0 contracts: error codes are UPPER_SNAKE (main e7f404c), the same as the executor's.
  - `warp.mode = "none"` (T17) maps to an op list with no `set_warping` or marker ops. The executor supports that.

## v2 spikes (#123, Live 12.4.17, harness 818a4e9, 2026-12-29)
- `Track.create_audio_clip(path, beats)` places the clip at exactly `beats`, transport stopped, in both Arrangement and Session view. The returned id is non-zero; the device still finds the clip by diffing `arrangement_clips`.
- New clips come in with `warping = 1` (the Auto-Warp preference). Setting `warping = 0` and `looping = 0` sticks.
- One plain insert (track + clip + warping + looping) is **1 undo step**. `Song.begin_undo_step` is not listed in `info`.
- A 3-minute 48 kHz file inserts in 16 ms. No focus steal and no CPU spike were seen (the focus check was weak: Chrome was not in front).
- **Live selects the new track and scrolls the Arrangement to it.** Accepted behaviour.
- Stopped, after a click at bar 17: `current_song_time` = `start_time` = 64, so a "playhead" drop lands at beat 64.
- Not run (the template set had an armed track): inserts while playing (S1c/S5b) and with Back to Arrangement lit (S1d). The Live gate #128 covers them, along with S6 (snapshot timing) and S7 (Live's `file_path` for a non-ASCII name).
