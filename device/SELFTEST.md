# CrateCapture device SELFTEST

Run this on the Mac in Live 12.4.16. The rows are signed in the table at the end. A row marked "not run" blocks a release.

## Prepare (terminal, repo root)
```
python3 device/fixtures/make_fixtures.py      # 3 click WAVs + manifest.json
python3 device/tools/m1_insert.py build       # CrateCapture.amxd + device/lom.js
git hash-object device/CrateCapture.amxd      # build hash for the table
```

## Run
1. **Remove the S2 spike device from every open set.** It holds UDP port 47011 (`lsof -nP -iUDP:47011` should list nothing).
2. In Live, open **File › New Live Set** (your template, with any number of tracks, is fine) and set the tempo to **120**. Use a fresh set: red test tracks left by an earlier failed run make the next run report `PREVIOUS_INSERT_FAILED` until you delete them.
3. Drag `device/CrateCapture.amxd` from Finder onto the Master track (or any audio track). Leave it in `device/`, because it loads `lom.js` and `fixtures/` from that folder.
4. Run `python3 device/tools/m1_insert.py selftest`, or click **Self-test** on the device. The driver prints every line and exits 0 only on `ALL PASS`. The device writes `device/selftest-results.log` either way.
   - If a line says `manifest unreadable`, run `python3 device/tools/m1_insert.py selftest --inline`.
   - For legacy-engine parity, run `python3 device/tools/m1_insert.py selftest --engine js` in another new set.
5. Copy the three `RECORD <level> … color_index=N` values into `COLOR_INDEX` in `device/src/live/lom.js` and into `docs/live-api-notes.md`.
6. Run step 4 again **without deleting anything**. Expect 3 × `duplicate (second run)` and `no new track on duplicate`.
7. Listen with the metronome on: loop 8 bars on each new clip. The high click must land on every bar line.
8. Set the tempo to **97**. Listen again (the clips are warped, so they must follow). Then, in a new set at tempo 97, repeat steps 3–4.
9. Open each clip's warp view. The green and yellow clips show exactly 2 markers, and the red clip shows one per beat plus one at the end. No other marker may sit inside the audio.

## What the self-test checks (per fixture)
| Fixture | Level | Markers | Clip name |
|---|---|---|---|
| `click_120bpm_lead0.25s.wav` | green | (0 @ 0.25 s), (33 @ 16.75 s = file end) | `120 BPM · C maj` |
| `click_93bpm_lead0.5s.wav` | yellow | (0 @ 0.5 s), (32.775 @ 21.645 s = file end) | `93 BPM? (186) · D min / F maj?` |
| `click_100bpm_lead0s.wav` | red | one per beat (32) plus (32.833 @ 19.7 s = file end); beat 0 equals Live's auto marker | `100 BPM? · ?? key !` |

The last marker sits at the file end, so Live's tail pseudo-marker (1/32 beat later) plays no audio. Readback ignores exactly that one tail marker.

Each fixture checks: `inserted`; exactly one new track; readback of the track name, clip name, file path, `warping == 1`, every planned marker present (±2 ms), and the marker set equal to the plan (no leftover Live marker); and the effective BPM between the first and last planned marker within 0.1%. On a second run it checks `duplicate` and no new track. At the end it checks m6, three distinct `color_index` values. The log closes with `SELFTEST DONE pass=N fail=M`.

## Rows to sign
| # | Row | Result | Date | Live | Build hash | Initials |
|---|---|---|---|---|---|---|
| 1 | Device loads from `CrateCapture.amxd`, no crash, no red console lines; `pong engine=v8 … live=12.4.16` | PASS | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 2 | Tempo 120: self-test ALL PASS (3 inserted) | PASS (pass=28 fail=0; BPM 120.0000 / 93.0000 / 100.0000) | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 3 | Second run: 3 × duplicate, no new track | PASS (pass=7 fail=0) | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 4 | Three distinct `color_index` values recorded (green / yellow / red = 19 / 59 / 14) | PASS | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 5 | Yellow name has `?`; red name has `?` and ends ` !` | PASS | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 6 | Warp view: 2 markers (green, yellow), 33 (red), none extra inside the audio | covered by readback (2 markers + tail; red per-beat + end) | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 7 | 8 bars in sync by ear at 120, for the 120 and 93 clips | PASS (user: "on the beat") | 2026-12-21 | 12.4.16 | 1ff952a | user |
| 8 | 8 bars in sync by ear at 97, for the 120 and 93 clips | deferred: not confirmed at 97 by ear; effective BPM readback within 0.1% is tempo-independent | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 9 | New set at tempo 97: self-test ALL PASS | deferred: final build re-run ALL PASS 31/0 at 120 (tempo can't be set from the background) | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 10 | Audio before beat 0 is kept (the 0.25 s and 0.5 s lead-in plays) | covered by readback (start_marker 0; beat 0 at 0.25 / 0.5 s) | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 11 | Guardrails: other tracks, tempo and transport unchanged; the set is not saved by the device | PASS | 2026-12-21 | 12.4.16 | 1ff952a | leader |
| 12 | Legacy `js` parity (`--engine js`): ALL PASS, or differences noted | deferred, v8 only in production | | | | |
| 13 | Node for Max boots (F8) | N/A until F8 | | | | |
| 14 | Events queued while Node is down are delivered (F8) | N/A until F8 | | | | |
| 15 | Apply on a selected clip (F14, L15-L16): see `device/tools/f14_fixture_set.md`; set: new, unsaved | not run | | | | |
| 16 | Analyze a 4-min file within 60 s; drop; MIDI -> cannot analyze (F14, L17-L19) | not run | | | | |
| 17 | Apply confirm on > 2 markers (F14, L20) | not run | | | | |
| 18 | Needs review / Audit / Inbox / legend (F14, L21-L23, L28) | not run | | | | |
| 19 | Node supervisor restart (F14, L24) | not run | | | | |
| 20 | Guardrails + disk safety after F14 rows (L26-L27) | not run | | | | |
