# F2 bench

Branch `team/f2-live-executor`. Date 2026-12-20. I did not drive Live (rule); the in-Live run is the leader's SELFTEST (below).

## Commands
```
node --test 'device/test/lom/*.test.mjs'                          # 73 pass, 0 fail (~9 s; property tests dominate)
python3 -m unittest discover -s device/test/lom -p 'test_*.py'    # 10 pass
python3 device/fixtures/make_fixtures.py                          # 0.6 s
python3 device/tools/m1_insert.py build                           # CrateCapture.amxd 6804 bytes
node <scratchpad>/bench.mjs                                       # FakeLom timing/call counts below
```

## Results
| What | Result |
|---|---|
| Fixtures | 120 BPM 16.750 s, first non-zero sample 0.25002 s; 93 BPM 21.645 s, 0.50002 s; 100 BPM 19.700 s, 0.00002 s. Two builds byte-identical (sha256) |
| S2 failure replayed in FakeLom (auto markers at beat 32, 2-marker floor) | old flow: beat-32 add is a no-op (reproduced); new flow: final markers exactly `(0@0.25),(32@16.25)` in v8 and js |
| Reconcile property, 500 random clips/plans (incl. octave ×2/×0.5, per-beat up to 400 markers, forced beat collisions) | 500/500 reach exactly the plan; mean 1.94 rounds, max 4 |
| Stricter Live (3-marker floor) | 150/200 loud `WARP_FAILED` (red, ` !`), 50 exact; **0 wrong-but-inserted** |
| Executor on a 44-track set (FakeLom) | green 2.0 ms, yellow 0.7 ms, red (32 markers) 2.0 ms; duplicate scan 0.3–0.4 ms. LOM writes per 2-marker insert: 1 track, 1 clip, 2 names, 1 warping, 1 color, 2 adds, 6 remove attempts (Live ignores the ones at the floor) |
| Self-test in FakeLom | run 1: ALL PASS, 3 inserted, color_index 12/14/15 distinct; run 2: ALL PASS, 3 duplicate, no new track; collision palette → `COLOR_INDEX_COLLISION` FAIL |
| amxd | header `ampf/aaaa/meta/ptch`, JSON round-trips, no `"project"` key, committed file == builder output |
| Driver exit codes (fake device on free ports) | ALL PASS → 0, FAIL → 1, silent → 2 |

FakeLom timings say nothing about Live's speed; LiveAPI calls in Live are ~0.1–1 ms each, so the 32-marker insert is ~100 calls and should stay well under 1 s. **[SELFTEST]** logs `timing_ms` and scan time per fixture.

## Not verified here (needs Live)
- Reconcile on real Live (the min-2 / occupied-beat model is inferred from the S2 log, not documented by Ableton).
- `Dict.import_json` on the manifest (button path); fallback `selftest --inline`.
- The three real `color_index` values (to copy into `COLOR_INDEX`).
- 8 bars in sync by ear at 97 and 120.

## Observed during the bench
- Live is currently running with the S2 spike device loaded: it holds UDP 47011. Remove it before loading CrateCapture.amxd (same port). Driver tests use free ports, so they never talked to it.

## Round 2 (after the Live SELFTEST pass=0 fail=4 and the peer review), 2026-12-21
Cause: Live's tail pseudo-marker at last + 1/32 beat (see `docs/live-api-notes.md`). The FakeLom used to model it as a removable real marker, so the old 500/500 result was FakeLom-only (review M5).
| What | Result |
|---|---|
| Tests | node:test 86/86 (adds the tail, M2–M5, m1 and m3 tests); python 10/10 |
| FakeLom model | real markers plus a reported tail at last + 1/32 (guessed spb); the last 2 reported markers can't be removed; an add on an occupied beat is ignored; out-of-order adds are ignored. One test each, plus a replay of the Live log |
| Fixtures | last marker at the file end: green (33 @ 16.75), yellow (32.775 @ 21.645), red 32 per-beat markers + (32.833 @ 19.7) |
| Reconcile property, 500 random | 500/500 equal to the plan (tail ignored); mean 1.47 rounds, max 2. Stricter floor (4 reported): 150/200 loud `WARP_FAILED`, 0 wrong-but-inserted |
| Executor, 44-track FakeLom set | green 2.2 ms (2 rounds; a helper marker resolves the 33 @ 16.75 vs auto 32 @ 16.75 order clash), yellow 0.7 ms (1 round), red 2.5 ms; duplicate scan (with verification) 0.5–0.8 ms |
| Self-test in FakeLom with 41 template tracks | run 1: ALL PASS, 3 inserted; run 2: ALL PASS, 3 duplicate; `color_index_set` 12/14/15 |
