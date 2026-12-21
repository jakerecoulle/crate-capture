# F2 assurance: Live op-executor and self-test

Date 2026-12-21. Branch `team/f2-live-executor` @ 7112de3, test-merged with current `main` (merge clean, then aborted; nothing committed but this file). Plan: `test-plan.md`. Live was NOT driven by assurance; in-Live evidence is the leader's logs (st2 28/0, st3 7/0, st4 31/0) and `device/SELFTEST.md`.

## Verdict: SHIP WITH FOLLOW-UPS
No blocker, no major. Tested status holds. "Verified" for the 97 BPM and by-ear-at-97 rows waits on the deferrals below.

## Results (merged tree)
| Case | Result | Evidence |
|---|---|---|
| node:test `device/test/lom/*.test.mjs` | pass | 86 tests, 0 fail (incl. FakeLom property/reconcile, selftest, TAIL, M2-M5) |
| python unittest `device/test/lom/test_tools.py` | pass | OK; fixtures regenerate |
| Service suite `make test` | pass | 163 passed |
| U40/U41/U42 colour: 3 distinct, collision FAILs | pass | tests listed; Live 19/59/14 |
| T14 attacks, own script (35 cases, FakeLom call log) | pass | delete_track, delete_device, set_tempo, start_playing, save, `__proto__`/constructor/toString/hasOwnProperty, case and trailing-space variants, `$track0` ref, raw LOM path as target, apply mode without flag, ops after readback: all failed before any LOM call, 0 calls, state unchanged |
| Malformed lists | pass | non-JSON/empty string -> BAD_JSON; null/array/number/ops null/empty/non-array op/empty op/null op/10k ops/slot -1 -> INVALID_OPS; no crash, no throw |
| Duplicate, PREVIOUS_INSERT_FAILED | pass | U10-U14, M3 tests; live st3: 3x `duplicate`, track count 44->44 |
| Tail marker | pass | TAIL tests (only exactly last+1/32 ignored; other leftovers still fail; replay of Live log); live st4 `markers_equal_plan 34 == 33` |
| U50/U51/U52/U53/U55 | pass | amxd magic `ampf`/`aaaa`, no `"project"`; fixtures byte-identical over 2 runs, WAVs git-ignored; ES5 test |
| D06 spike removed | pass | no `device/spike`; only prose mentions remain |
| Build hash | pass | `git hash-object device/CrateCapture.amxd` = 1ff952a, matches SELFTEST rows; `device/lom.js` equals `src/live/lom.js`; last lom.js commit 00:02, final run 00:05 |
| In Live: L00-L10, L14, L17-L18, L20-L21 (rows 1-5, 11) | pass (leader logs) | st2/st3/st4, SELFTEST rows 1-5, 11; BPM 120.0000/93.0000/100.0000 |
| L11 by ear at 120 | pass | user "on the beat" (row 7) |
| L02/L04/L12/L13: tempo 97 | NOT RUN | rows 8, 9 deferred |
| L30 legacy js engine | NOT RUN | row 12 deferred; v8 is production |
| L15, L16, L22-L29, L95 | NOT RUN | not in SELFTEST.md; screenshots not attached |

## Concerns
1. **Minor** — Tempo-97 matrix and by-ear at 97 not run (SELFTEST rows 8, 9). Mitigation: readback BPM within 0.1% is tempo-independent and the user confirmed at 120. Owner: leader or user. Per plan L94 a "not run" row blocks the release gate, not F2 ship; record the deferral in followups.
2. **Minor** — No missing-file / zero-byte / odd-path / stress / big-set / transport-playing runs in Live (L22-L29). FakeLom covers missing file (flagged red track `? capture failed`, track left in set). Owner: developer, in a pre-M4 Live pass.
3. **Minor** — A missing `id` or `mode` is accepted: `mode` defaults to insert and the result carries `id: undefined`. A caller bug (F8) would produce unmatched acks. Add validation. Owner: F2 developer or F8.
4. **Minor** — `create_audio_clip` path accepts `..` segments (absolute only). Live validates the file and the op only creates audio clips, so low risk. Owner: F2 developer.
5. **Minor** — U23 (a LOM call that never returns), U36 200-char names and U37 name truncation have no dedicated test. Owner: F2 developer.
6. **Minor** — Tail-marker rule depends on Live 12.4.16 behaviour; a Live update could change it. Self-test is the tripwire; the notes already say re-run.
