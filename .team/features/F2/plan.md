# F2 plan: Live op-executor + self-test

Branch `team/f2-live-executor` (from `team/s2-live-insert` + `main`). Epic #7, stories #8 #9 #10.

## Key S2 finding that shapes the executor
The S2 log (`s2-results.log`, v8 and js) shows *why* "beat 32 at true tempo" failed:
- A fresh clip has Live's auto markers `(0 @ 0)`, `(32 @ file_end)`, `(32.03125 @ file_end+)`.
- `remove_warp_marker` on all three removed only the first one: **Live keeps at least 2 markers** (same in both clears, both engines).
- The planned second marker was `(32 @ 16.25)`. A marker already sat at beat 32, so the add was a no-op and Live's guessed tempo stayed.

So "remove all, then add" cannot work. The executor **reconciles**: add the planned markers that don't collide, remove unplanned markers while more than 2 remain, repeat (max 4 rounds). Simulated on the S2 log state it converges in 3 rounds to exactly the 2 planned markers. FakeLom models the min-2 rule and the no-op add on an occupied beat, and a test replays the S2 failure.

## Files (all owned by F2)
| File | What |
|---|---|
| `device/src/live/lom.js` | ES5 executor, loads in `v8` (chosen) and `js`. Whitelist, validation, guardrails, reconcile, readback, self-test, log file |
| `device/CrateCapture.amxd` | Generated: passthrough, `live.thisdevice`, `[v8 lom.js]`, Self-test button, `udpreceive 47011` / `udpsend 47012` |
| `device/tools/m1_insert.py` | stdlib: `build` (amxd + copy lom.js next to it), `ping`, `selftest`, `exec FILE` over OSC; prints and saves the log |
| `device/fixtures/make_fixtures.py` | stdlib WAV writer; 3 fixtures + `manifest.json` with full op lists (git-ignored WAVs) |
| `device/test/lom/*.test.mjs`, `fake_lom.mjs` | node:test; FakeLom exported for F8 (T15) |
| `device/SELFTEST.md` | Steps + rows to sign |
| `docs/live-api-notes.md` | Engine, marker form, units, min-2 rule, filepath, amxd crash, color indices |
| remove `device/spike/**`; root `.gitignore`: replace the spike log line with `device/lom.js`, `device/selftest-results.log` |

Why `lom.js` is copied next to the `.amxd`: S2 proved a script next to the device loads; loading `src/live/lom.js` from a subfolder is unverified in Live. `build` copies it (git-ignored); `selftest` refreshes the copy if stale (`autowatch=1` reloads it).

## Interface (contract for F8 / F14; F0 contracts not merged yet, so coded against spec §5)
Inlet message `exec <json>`; JSON is `{"id":"…","mode":"insert"|"apply","confirm_replace":bool?,"ops":[…]}`.
Outlet messages: `/lom/log <line>` and `/lom/result <json>`:
```
{"id","status":"inserted|duplicate|failed|applied","error":{"code","message"}?,
 "readback":{"track_name","clip_name","color","color_index","warping","warp_markers":[…],"file_path",
             "checks":[{"name","ok","detail"}],"extra_markers":[…]},"timing_ms"}
```
Ops (spec §5 names): `find_clip_by_path`, `create_audio_track`, `set_track_name`, `create_audio_clip`, `set_warping`, `remove_existing_warp_markers`, `add_warp_marker`, `set_clip_color`, `set_clip_name`, `readback`. Refs: `$track`, `$clip` (insert), `$selected_clip` (apply, for F14).
`readback` arg: `{"level":"green|yellow|red"}`. Expected names, path, warping and markers are derived from the ops themselves.

## Validation (before any Live call; a bad list makes zero calls)
- Op name in whitelist; arg count and types.
- insert: `find_clip_by_path` first if present, `create_audio_track` takes no index (always −1), `create_audio_clip` only on `$track` slot 0, refs used only after they are created, `readback` last.
- apply: no `create_*`/`find_*`; only `$selected_clip`.
- `remove_existing_warp_markers` only on `$clip`, or on `$selected_clip` when it has ≤ 2 markers or `confirm_replace` is true (else `NEEDS_CONFIRM`, no calls).

## Runtime guardrails
All mutations go through `mut()`: allowed calls `create_audio_track(-1)` on `live_set`, `create_audio_clip` on the new track's slot 0, `add_warp_marker`/`remove_warp_marker` on the owned clip; allowed sets: `name` (owned track/clip), `color`, `warping` (owned clip). Owned ids come from this op list (new track id = after-ids minus before-ids, exactly one). Anything else throws `GUARDRAIL`.

## Data flow (insert)
find → (duplicate: read back the found clip, status `duplicate`, stop) → create track → name → create clip (check `has_clip`) → warping=1 (re-read, retry every 100 ms up to 1 s) → remove existing (what Live allows) → add markers (form B, seconds) → reconcile → color, name → readback.
Readback fail on markers → reconcile once more → if still failing: name += ` !`, color red, `failed` `WARP_FAILED`. Any other failure after the clip exists → same red/`!` marking, `failed` with the op's code.
Readback: names equal; `warping==1` (if set_warping was in the list); each planned marker present (beat 1e-6, sample 2 ms); no extra marker inside the planned beat range (extras outside are reported, not failed); `file_path` equal; `color_index` equals `COLOR_INDEX[level]` once recorded (null until the leader's run; logged as `RECORD`).

## Self-test (`selftest` message / button / `m1_insert.py selftest`)
Reads `fixtures/manifest.json` (Dict.import_json), substitutes the fixture dir, runs each op list through the same `exec` path:
1. `click_120bpm_lead0.25s.wav` green, 2 markers (0@0.25, 32@16.25): the exact S2 collision.
2. `click_93bpm_lead0.5s.wav` yellow, name with `?`, 2 markers (0@0.5, 32@21.145).
3. `click_100bpm_lead0s.wav` red, name ending ` !`, one marker per beat (DRIFT_SEVERE path, 32 markers, beat 0 equals Live's auto marker).
Per fixture PASS if `inserted` with all checks, or `duplicate` with no new track. Then m6: three distinct `color_index`. Logs song tempo, engine, Live version, find-scan time. Ends with `SELFTEST DONE pass=… fail=…`. Log in `device/selftest-results.log`.

## Tests (node:test, `node --test device/test/lom/`)
FakeLom: tracks/slots/clips with ids, auto markers on load (guessed tempo), min-2 removal rule, no-op add on occupied beat, form B only in `js` mode, monotonic marker check, call log.
- whitelist rejects unknown op with zero Live calls; arg validation; ref-before-create; apply mode rules
- T14: op list and call log never contain `clear_warp_markers`; markers removed one by one via `remove_warp_marker`; static source check
- guardrails: never deletes, never sets tempo/transport, never `save`, only touches created ids; existing tracks untouched (deep-equal snapshot)
- S2 replay: auto markers at 32 → final markers exactly planned
- reconcile: per-beat markers, beat-0 equal to auto marker, unremovable marker → `WARP_FAILED` red ` !`
- duplicate: second run → `duplicate`, track count unchanged, readback of found clip
- deferred warping: set lands after 300 ms → ok; never lands → `WARPING_FAILED`
- readback mismatches (name) → `failed READBACK_MISMATCH`
- color index table + m6 distinctness check in self-test
- self-test end to end in FakeLom for both engines: 3 PASS, then second run 3 duplicate PASS
- `deviceDir`/`posixFromMax`, `parseDictProp` forms
- Python: `m1_insert.py` OSC codec round trip + amxd round trip; fixture onset check (`python3 -m unittest`)

## Bench
- Fixture truth: onset of first click at `lead` ± 1 sample, BPM from click spacing.
- Executor timing on FakeLom for a 43-track × 8-slot set (find scan) and the 32-marker reconcile; LOM call counts.
- amxd parses back; size.
- Live itself: leader runs SELFTEST (I do not drive Live).

## Clarifications applied (leader, main 0034f53, 2026-12-20)
- Readback: marker set **equals** the plan (±2 ms); a leftover Live marker → `WARP_FAILED` / `EXTRA_MARKER`. "Clear first" = `remove_existing_warp_markers` (one by one; Live refuses the last 2), then reconcile.
- Clip creation fails → track kept, named `? capture failed`, coloured red (`CLIP_CREATE_FAILED`).
- Self-test records the snapped `color_index` per level and asserts three distinct (`COLOR_INDEX_COLLISION`).
- Error codes aligned to the assurance test plan: `OP_NOT_ALLOWED`, `WARP_TIMEOUT`, `CLIP_CREATE_FAILED`, `MARKERS_LT_2`.
