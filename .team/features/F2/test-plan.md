# F2 test plan: Live op-executor and self-test (milestone M1)

Epic #7. Stories #8 (F2.1 `lom.js` + FakeLom tests), #9 (F2.2 self-test fixtures at tempos 97/120 with readback), #10 (F2.3 idempotency, anchors, engine notes, signed SELFTEST).
Written from the spec (§5, §6 F2, "S2 results folded in", Amendments m6) and the S2 bench, before F2 code. Author: assurance. Date 2026-12-20.

Legend. Auto: **A** = node:test in CI (FakeLom), **S** = scripted by assurance, **L** = needs Live 12.4.16 on the Mac (manual, signed in SELFTEST.md).
Priority: **P0** = R1 (colour, `?` name, alert-level readback), **P1** = R4 insert correctness, **P2** = polish.
Device features cap at "tested" in CI; "verified" needs the signed SELFTEST (DoD, M4L section).

## Acceptance criteria mapped to cases

| AC (§6 F2) | Cases |
|---|---|
| Self-test inserts the 120 BPM / 0.25 s-lead and 93 BPM / 0.5 s-lead fixtures at project tempos 97 and 120 | F2-L01..L04 |
| Readback passes: names, `color_index`, warping, markers within 2 ms | F2-U20..U29, F2-L05..L08 |
| In sync for 8 bars by ear | F2-L10..L13 |
| Second run gives `duplicate` and no new track | F2-U10..U13, F2-L14..L16 |
| Anchors with audio before beat 0 work (else `clip_mode=aligned`) | F2-L17..L19. **Already settled by S2: `exact` stays**; tests confirm, they do not reopen it |
| Engine (v8/js) and `add_warp_marker` form recorded | F2-D01..D05 |
| Signed SELFTEST rows | F2-L90..L95 |
| FakeLom tests for op list, whitelist, guardrails, T14 | F2-U01..U09 |
| `device/spike/**` removed after porting | F2-D06 |

## A. Unit: FakeLom, `device/test/lom/**` (node:test, CI)

FakeLom must model what S2 learned: deferred `warping`, Live's auto markers at a guessed tempo (a 2-marker default grid), `color` snapped to a palette index, `patcher.filepath` = folder. Tests must fail if FakeLom is replaced by a permissive stub (one test asserts FakeLom rejects a call Live rejected, e.g. `add_warp_marker` form A in the legacy engine).

### A1. Whitelist and guardrails
| ID | Case | Expected | Pri |
|---|---|---|---|
| F2-U01 | Each of the 10 whitelisted ops runs with valid args | Accepted | P1 |
| F2-U02 | Unknown ops: `delete_track`, `delete_clip`, `delete_device`, `clear_warp_markers`, `set_tempo`, `start_playing`, `save`, `set_track_arm`, `fire` | Rejected before any LOM call; error `OP_NOT_ALLOWED`; FakeLom call log is empty | P1 |
| F2-U03 | Wrong arity / wrong types (`create_audio_clip` with a relative path; `set_clip_color` with a string) | Rejected, no LOM call | P1 |
| F2-U04 | `$var` used before defined; `$clip` used on a track op | Rejected | P1 |
| F2-U05 | Guardrail spy: run the full insert list, assert the FakeLom call log contains no `delete_*`, no `save`, no tempo or transport setter, no write to any object other than `$track`/`$clip` | Pass | P0 |
| F2-U06 | Pre-existing state untouched: snapshot FakeLom (5 tracks incl. a group, a return, MIDI, selected track in the middle) before and after | Diff = exactly one new track at the end (index -1), one clip in its slot 0 | P1 |
| F2-U07 | Op targeting a pre-existing clip (`$clip` bound by `find_clip_by_path` only for the duplicate check) with a write op (`set_clip_name`) | Rejected outside Apply mode. Apply is F14; confirm lom.js exposes it only behind an explicit flag | P1 |
| F2-U08 | **T14**: the op list for a fixture event contains no `clear_warp_markers`; `remove_existing_warp_markers` is implemented as a per-marker `remove_warp_marker(beat_time)` loop (spy) | Pass | P1 |
| F2-U09 | Ops run deferred, never inside an observer callback (FakeLom scheduler asserts the call stack is not an observer) | Pass | P1 |

### A2. Idempotency (`find_clip_by_path`)
| ID | Case | Expected |
|---|---|---|
| F2-U10 | Path present in some track's clip slot | Reply `duplicate`; no `create_*` call; readback returned |
| F2-U11 | Path present only on the 40th of 50 tracks, on a later scene slot | Found (scan covers all clip slots of all tracks) |
| F2-U12 | Tracks that are MIDI, group, return, or have empty slots / clips without `file_path` | No throw; scan continues |
| F2-U13 | Near-miss paths: same filename other folder; trailing slash; case-only difference; symlinked path to the same file (decision needed: realpath or string equality, **Ambiguity** B1) | Not a duplicate for different files; document the symlink result |
| F2-U14 | Two-op-list race: same path submitted twice back to back before the first finishes | Second returns `duplicate` or is serialized; never two tracks (I1: at most one track per `clip_path`) |

### A3. Insert path, failure paths
| ID | Case | Expected |
|---|---|---|
| F2-U15 | `create_audio_clip` on a missing file | Error `CLIP_CREATE_FAILED`; no marker or colour ops attempted; ack-able as `failed`; no deletion of the empty track (guardrail). **Ambiguity** B2: an empty named track remains. Assurance will flag as Major if it is left unflagged and un-coloured |
| F2-U16 | `has_clip` false after `create_audio_clip` | Same as U15 |
| F2-U17 | `set_warping` lands late (deferred 300 ms) | Executor re-reads until 1; passes |
| F2-U18 | `set_warping` never lands | Fails at 1 s, error `WARP_TIMEOUT`; no markers written |
| F2-U19 | Markers requested before warping lands (S2 shows same-tick works; FakeLom with deferred warping must still pass) | Passes |
| F2-U20 | Marker add fails once, succeeds on the retry | Exactly one retry; result `inserted` |
| F2-U21 | Marker add fails twice | Clip kept (not deleted), name gets ` !`, colour red, ack `failed` `{code:"WARP_FAILED"}` with the readback; exactly 2 attempts total |
| F2-U22 | `remove_warp_marker` refused by Live for the last 1-2 markers (S2 risk list) | Executor continues; final marker set equals the plan, or readback fails loudly. See U29 |
| F2-U23 | Op list longer than 15 s | The 15 s timeout is F8; F2 only guarantees executor returns a result object per op (no hang when a LOM call never returns: fake never replies, harness timeout) |

### A4. Warp markers (the S2 finding: **second marker is mandatory**)
| ID | Case | Expected | Pri |
|---|---|---|---|
| F2-U24 | `add_warp_marker` is invoked as form B: one JSON-string argument `{"beat_time":x,"sample_time":y}` | Spy sees a string; `sample_time` passed unconverted in **seconds** | P1 |
| F2-U25 | Plan with 2 markers (beat 0 at 0.25 s, beat 32 at the clip's end region) on a FakeLom whose auto grid is 116.4 BPM | Final readback: exactly the planned markers; effective tempo between them = planned (120) within 0.1% | P0 |
| F2-U26 | **Regression of the S2 failure**: set only beat 0 (one marker) | FakeLom keeps its auto end marker at the guessed tempo; effective tempo is 116.4, not 120. The test asserts the executor/readback REJECTS a single-marker plan (`MARKERS_LT_2`) | P0 |
| F2-U27 | `DRIFT_SEVERE` plan: one marker per measured beat (e.g. 60 markers) | All present; each within 2 ms; order ascending by `beat_time` | P1 |
| F2-U28 | Short clip: second marker at `(m, anchor+P)` (clip shorter than anchor + one bar) | Present; readback passes | P1 |
| F2-U29 | **Extra markers**: after removal and adds, FakeLom still holds a stray Live auto marker not in the plan | Readback FAILS with `EXTRA_MARKER`. Spec text only requires planned markers present; stray auto marker = wrong tempo = silent error. **Ambiguity** B3; assurance asserts the stricter rule | P0 |
| F2-U30 | Anchor before beat 0: `sample_time` 0.25 and 0.5 (audio before beat 0) | Accepted, no clamping to 0 | P1 |
| F2-U31 | `beat_time` 0 and `beat_time` 64 with `m=2` / `m=0.5` (octave factor) | Marker values passed unchanged (F5 owns the math; executor does not recompute) | P1 |
| F2-U32 | Marker times non-monotonic, duplicate `beat_time`, negative `sample_time`, NaN | Rejected before any LOM call | P1 |

### A5. Readback (ack `inserted` only if all pass)
| ID | Case | Expected | Pri |
|---|---|---|---|
| F2-U33 | Happy path readback has: track name, clip name, `color_index`, warping, `warp_markers`, `file_path` | All fields present | P1 |
| F2-U34 | One-field mismatch each: track name; clip name; `color_index`; `warping=0`; one marker missing; `file_path` different | Each yields a failing readback naming the field (6 parametrized) | P0 |
| F2-U35 | Tolerance edges: marker `sample_time` off by 1.9 ms PASS, 2.1 ms FAIL; `beat_time` off by 5e-7 PASS, 2e-6 FAIL | Boundaries as spec | P1 |
| F2-U36 | Names with `·` (middle dot), `–` (en dash), `?`, accents, emoji, 200 characters | Round-trip equal, or the truncation point is recorded in live-api-notes. Legacy `js` engine UTF-8 risk (S2) is recorded for the chosen engine | P1 |
| F2-U37 | Track name longer than Live accepts | Recorded; not a silent mismatch (readback fails loudly or truncates the same in plan) | P2 |

### A6. Colour, names, the R1 alert surface at the device level (m6)
| ID | Case | Expected | Pri |
|---|---|---|---|
| F2-U40 | **Three distinct `color_index` values**: map `0x3DC300` (green), `0xFFE600` (yellow), `0xFF3636` (red) through the FakeLom palette | `idx(green) != idx(yellow) != idx(red) != idx(green)`; the self-test asserts it and FAILS if any two collide | P0 |
| F2-U41 | Palette collision fixture (FakeLom palette snaps yellow and red to the same index) | Self-test result FAIL with `COLOR_INDEX_COLLISION` | P0 |
| F2-U42 | Expected `color_index` per level is read from one table (`live-api-notes.md` values copied into a constant) and a readback with the wrong level's index fails | Pass | P0 |
| F2-U43 | Yellow and red fixture events: clip name contains `?`; red system name ends ` !` (names come from F5; executor must not strip or alter them) | Readback name equals planned name | P0 |
| F2-U44 | Colour is applied to the clip, not only the track | `clip.color_index` read; track colour documented | P1 |
| F2-U45 | `WARP_FAILED` path colours the clip red and appends ` !` even when the plan said green | Red index, name ends ` !` | P0 |

### A7. Harness and file checks
| ID | Case | Expected |
|---|---|---|
| F2-U50 | `CrateCapture.amxd` container: header magic `ampf`, type `aaaa`, `meta`, `ptch` chunk, JSON parses | Pass |
| F2-U51 | The amxd JSON contains no hand-written `"project"` key (S2: it crashed Live with SIGSEGV) | Pass |
| F2-U52 | `device/fixtures/make_fixtures.py` is deterministic: two runs give identical sha256; first click at 0.25002 s +/- 0.1 ms (120 BPM file, 16.75 s) and 0.50002 s (93 BPM file, 21.645 s) | Pass |
| F2-U53 | Fixture WAVs are git-ignored; `make fixtures` regenerates them | Pass |
| F2-U54 | Ported spike tests (the 6 from `team/s2-live-insert`) still pass in the new location | 6/6 |
| F2-U55 | Code is ES5-compatible (runs in v8 and js engines): lint/parse check on `lom.js` | No `let/const`, arrow, template literal if legacy `js` is chosen; else the doc says v8 only |
| F2-U56 | `m1_insert.py` exits non-zero on any FAIL line and on no response (device not loaded); exits 0 only on all PASS | Pass (mock OSC server) |

## B. Live self-test on the Mac (manual, L). Setup: Live 12.4.16, Max 9.1.5, set with 3 existing tracks (one MIDI), metronome on, project tempo as stated.

| ID | Case | Steps | Expected | Pri |
|---|---|---|---|---|
| F2-L00 | Load | `make fixtures`; drag dev `CrateCapture.amxd` onto Master; open Max console | Loads, no red lines in the console; no crash (S2 crash regression) | P1 |
| F2-L01 | Matrix 1 | Tempo 120; click Self-test (fixture 120 BPM, lead 0.25 s) | All rows PASS | P1 |
| F2-L02 | Matrix 2 | Tempo 97; same fixture | All rows PASS | P1 |
| F2-L03 | Matrix 3 | Tempo 120; fixture 93 BPM, lead 0.5 s | All rows PASS | P1 |
| F2-L04 | Matrix 4 | Tempo 97; fixture 93 BPM | All rows PASS | P1 |
| F2-L05 | Names | Read track and clip names | Track `Artist – Title`; clip `120 BPM · C maj` form incl. `·` and `–` intact | P1 |
| F2-L06 | Colour per level | Self-test inserts a green, a yellow and a red clip | Three visibly different colours; recorded `color_index` x3 written to `docs/live-api-notes.md` and all distinct | P0 |
| F2-L07 | `?` names | Yellow clip name has `?`; red clip name has `?` and ends ` !` | Yes | P0 |
| F2-L08 | Warping | `warping == 1` read back on every clip | Yes | P1 |
| F2-L09 | **Two markers** | Open clip, Warp markers view | Marker at beat 0 on the first downbeat (0.25 s / 0.5 s +/- 2 ms) and a second marker later at the analysed tempo; no third auto marker at a wrong tempo | P0 |
| F2-L10 | **Tempo is true** (the S2 failure) | Read beat 32 position (or last marker) vs the source click time | Within 0.1% at tempo 97 and 120, both fixtures. The S2 run failed this: this row must now PASS | P0 |
| F2-L11 | Listen, 8 bars, tempo 120, fixture 120 | Metronome + clip, loop 8 bars | Clicks coincide with the metronome for 8 bars; downbeat on bar-1 beat-1 | P1 |
| F2-L12 | Listen, 8 bars, tempo 97, fixture 120 | same | Same (the clip is warped to 97) | P1 |
| F2-L13 | Listen, 8 bars, tempo 97 and 120 with the 93 BPM fixture | same | Same | P1 |
| F2-L14 | Duplicate | Click Self-test a second time without deleting anything | Ack `duplicate`; track count unchanged; no new clip | P1 |
| F2-L15 | Duplicate after save+reload of the set | Save, reopen, click again | `duplicate` (path-based, survives reload) | P2 |
| F2-L16 | Duplicate after the user deletes the track | Delete the track, click again | Inserts a new track (not a false duplicate) | P1 |
| F2-L17 | Lead-in audio | Play from clip start | The 0.25 s / 0.5 s of audio before beat 0 is present and not cut (clip_mode=exact) | P1 |
| F2-L18 | Clip start vs beat 0 | Clip view | Beat 0 marker sits at the first click, not at clip start | P1 |
| F2-L19 | `clip_mode` | Confirm no `clip_aligned.wav` path is used and the decision is written in docs | Documented as `exact` | P2 |
| F2-L20 | Track count delta | Count tracks before and after one run | +1 per run (S2 test artifact of +2 came from the self-test queuing two fixtures; the test must compute the expected delta per run) | P1 |
| F2-L21 | Guardrails live | Before/after: other tracks' names, clips, devices; project tempo; transport state; "modified" flag and the saved `.als` mtime | Only the new track differs; tempo unchanged; transport not started; set not saved by the device | P1 |
| F2-L22 | Insert while transport is playing | Press play, click Self-test | Clip is created but not launched; playback of other tracks uninterrupted | P1 |
| F2-L23 | New track position | Select a middle track, click Self-test | New track appended at the end (-1), not after the selection | P2 |
| F2-L24 | Path edge cases | Fixture copied to a folder with spaces, an apostrophe, non-ASCII (`Müsli`), and a 200-char path | Inserts and reads back, or fails loudly with a code | P1 |
| F2-L25 | Missing file | Event with a non-existent absolute path | Ack `failed`; check what is left in the set (empty named track?). Report per B2 | P1 |
| F2-L26 | Unreadable / zero-byte / non-audio file as `.wav` | Event | Fails loudly; no crash of Live | P1 |
| F2-L27 | Stress | 20 consecutive inserts of distinct copies of the fixture (random 0..2 s gaps) | 20 new tracks, 20 readbacks PASS, no `race LOST` (S2 deferred `warping`), Live responsive | P1 |
| F2-L28 | Big set | Run in a set with 40 tracks and 200 clips | Duplicate scan completes < 2 s | P2 |
| F2-L29 | Live Undo | Cmd+Z after an insert | Documented behavior (info) | P2 |
| F2-L30 | Engine | Run the full self-test on v8 and on legacy js | Both results logged; the chosen engine passes everything; any difference recorded (S2: form A fails on js) | P1 |

## C. SELFTEST.md signing (DoD M4L section)

| ID | Case | Expected |
|---|---|---|
| F2-L90 | File exists with rows for: loads from the .amxd (Node for Max boot row is F8, marked N/A for F2), absolute-path event creates track/clip/names/colour, click-track on grid 8 bars, `?`/colour for yellow/red, queued-while-down (N/A until F8, marked), Apply (N/A until F14) | Present; N/A rows explicit, not blank |
| F2-L91 | Every row has date, Live version (12.4.16), device build hash, PASS/FAIL, initials | Complete |
| F2-L92 | Build hash equals `git hash-object device/CrateCapture.amxd` of the shipped file | Match |
| F2-L93 | Signer is the user or the leader with the user present (computer use on Live is permission-gated and may time out, as in S2) | Recorded |
| F2-L94 | A row marked "not run" | Counts as BLOCK for release; F2 status stays "tested" |
| F2-L95 | Screenshot of the three colours and the marker view attached under `.team/features/F2/` | Present |

## D. Docs and cleanup

| ID | Case | Expected |
|---|---|---|
| F2-D01 | `docs/live-api-notes.md` records: engine (v8 or js) and why; `add_warp_marker` form B and the forms that failed per engine; units = seconds; same-tick-safe; second marker rule and Live's guessed-tempo numbers (116.4 / 90.8 BPM); three `color_index` values; `patcher.filepath` = device folder; no hand-written `project` block; removal of all markers may be refused | All present |
| F2-D02 | The note says anchors with audio before beat 0 work and `clip_mode=exact` stands | Present |
| F2-D03 | The note lists known Live API errors that only appear in the Max console (not in the log file) | Present |
| F2-D04 | README / W1 delivery step text matches reality (Self-test button name; `make fixtures`) | Match |
| F2-D05 | The `.amxd` is committed in dev (unfrozen) form; frozen copy is F20 | True |
| F2-D06 | `device/spike/**` removed; `git grep spike` finds no live references | Clean |
| F2-D07 | Ownership: F2 touches only its §6 files; no `device/src/node/**` or `device/src/live/observe.js` | True |

## E. R1 summary for F2 (what must hold)

1. Three levels = three distinct `color_index` values, measured in Live and asserted in the self-test (U40, U41, L06).
2. Yellow and red names carry `?`; red-system names end ` !` (U43, L07).
3. A colour or name mismatch can never ack `inserted` (U34, U42).
4. A stray auto marker cannot hide a wrong tempo (U26, U29, L09, L10).
5. Failure after clip creation is loud: red, ` !`, `WARP_FAILED`, readback in the ack (U21, U45).
Device alerts beyond colour and name (Needs review list, notification, badge) are F13/F14/F9; F2 only proves the colour and name channel.

## F. Ambiguities and spec gaps

- **B1.** `find_clip_by_path`: string equality or realpath? Symlinks and case-insensitive APFS.
- **B2.** After `create_audio_track` succeeds and `create_audio_clip` fails, the executor may not delete (guardrail). A named empty track stays in the set. Needs a rule: colour it red and name it `? <name> !`, or leave it and tell the user.
- **B3.** Readback checks "every planned marker is present", not "no other marker". Without a count check, Live's auto end marker (wrong tempo) can stay and still ack `inserted`. Recommend adding `markers.length == planned.length`.
- **B4.** "In sync for 8 bars by ear" is subjective; assurance proposes a numeric check as well (beat 32 within 0.1%, L10).
- **B5.** Who enforces "at least 2 markers": `plan.mjs` (F8), the F5 scorer, the schema (F0), or `lom.js`? Test U26 puts it in `lom.js`.
- **B6.** The three `color_index` numbers are only known after the Live run; the F2 spec says "the index S2 recorded", but the S2 bench did not record them. F2 must record them.
- **B7.** The self-test button needs the Node-free path (F8 not yet built): confirm the self-test calls `lom.js` through the same entry point the Node side will use.

## G. Counts

Automated (FakeLom) about 56; live manual about 31 (incl. 6 signing rows); docs 7. Total about 94.
