# F14 plan: device UI (Node logic + Live JS)

Author: developer (F14). Branch `team/f14-device-ui`. Binding: wave3-rulings F14 A1-A10, F17 A3/A4, F12 A6/A7/A10.
Rule when unsure: the R1-safe reading (more alerts, never fewer). Choices are logged at the end.

## Scope of this run
Node logic and Live JS with mock-LOM tests. No Live session. The `.amxd` change is a generator script + a reviewable
patcher plan; the committed `CrateCapture.amxd` is **not** rebuilt (the leader builds and loads it in a new empty set).

## Files
| File | Change |
|---|---|
| `device/src/node/ui.mjs` (new) | Pure helpers (verdicts, inputs, ordering, Apply plan, drop/region, render) + `createUi()` controller + `attachToMax()` |
| `device/src/live/observe.js` (new, ES5, v8) | Watches `live_set view detail_clip`, reports the selection as JSON; Node supervisor (restart with backoff, F8 A16) |
| `device/src/live/lom.js` | Apply: `expect {clip_id, file_path}` binding (`SELECTION_CHANGED`), apply readback checks file_path + color_index; new mode `cleanup` with the one op `flag_orphan_track` (rename `? capture failed` + red; never delete) |
| `device/src/node/plan.mjs` | one line: `validateRequest` accepts mode `cleanup` |
| `device/src/node/main.mjs` | two lines in `startInMax`: dynamic `import("./ui.mjs")` and `attachToMax` (F6b touches `stop()`; no overlap) |
| `device/tools/f14_patcher.py` (new) | Generates the F14 patcher (reuses `m1_insert.py` helpers): `node.script main.mjs`, `v8 lom.js`, `v8 observe.js`, `live.drop`, panel objects. Never writes a `"project"` block; `--check` asserts that |
| `device/tools/f14_fixture_set.md` (new) | Manual Live recipe, new unsaved sets only (A10) |
| `device/test/ui/*.test.mjs` (new) | unit + integration (FakeLom running the real lom.js, real `createBrain`, a panel FakeService) |

## Data flow
```
Live selection --observe.js--> "selection <json>" --> node.script (ui.mjs onSelection, 250 ms debounce)
live.drop ------------------> "drop <path...>"   --> ui.mjs normalizeDrop -> first audio file (A7)
ui.mjs --POST /analyze {request_id, path, region}--> service (F12) --> result/1 + request_id (stale ids dropped)
Apply  --> planApply(result, selection) --> brain.exec({mode:"apply", expect, ops}) --> lom.js (shared lock)
Lists  <-- GET /captures (needs_review, insert_failed, inboxed, audit filter) + /status + /health (60 s)
Answers --> POST /reviews (review/1); item leaves only after the reload (no optimistic removal)
ui.mjs --> "panel <cmd> ..." messages --> patcher widgets (umenu rows, comments, live.text buttons)
```

## Key functions (ui.mjs)
- `reviewBody({press, item|path, source, review_id})` -> review/1. Per-dimension presses; the other dimension is `skip` (T04). Confirm-both posts `correct/correct` (A2 for audits).
- `parseBpmInput(s)` 20..400 finite; `KEY_NAMES` (24), `relativeKey`, `shortKey`, `fmtBpm` (mirrors F5 naming).
- `sortReview(items)` A5: `insert_failed` first, then red, then yellow, newest first.
- `checkResultForApply(result, ctx)` T08/T09: level present and valid per dimension; `color_rgb == LEVEL_RGB[level]`; non-green name has `?`/`!`, green has neither; `analyzer_version.service == /health.version` when known.
- `planApply({result, selection, analyzed, override, confirmReplace, id})` -> lom request, no `create_*`/`find_*`/`set_track_name`. Warp `none` -> no warp ops. Analysis failure (`ANALYZER_UNAVAILABLE`/`ANALYSIS_FAILED`, warp none) -> `? ` prefix on the current name (m5 reconcile), idempotent.
- Overrides (A3): `double`/`half` scale marker beat_times (octave only), key pick replaces the key part; the color stays the service level, a green that the user corrected is shown yellow with `?` (never an upgrade). Typed non-octave BPM: label only, Apply refuses to warp to it.
- `regionFromClip(sel)`: start/end markers -> seconds (unwarped: seconds; warped: piecewise-linear over warp markers). Unknown -> no region (whole file) and the panel says so.
- `normalizeDrop(args)`: `file://` decode, `Macintosh HD:/` form, first audio file; folders, `.als`, `.amxd`, non-audio -> message.
- `render(state)` -> list of panel messages (pure; T41 wording).
- `createUi({brain, client, ...})`: refresh on boot, on `review.changed` (debounced), every 60 s health; Inbox insert / insert all (sequential, cancel, confirm > 10) / dismiss; analyze; apply; wrong-green banner (F17 A4); observer + "waiting for lease (N s)" (A1); orphan cleanup after `EXECUTOR_TIMEOUT` (A4).

## Edge cases (R1 first)
Failed POST keeps the item and review_id (retry reuses it). Service down -> counts `?`, buttons off, list marked stale with age. Health failure -> calibrating "unknown", never "calibrated". Result for another clip/file -> Apply disabled. File size/mtime changed since analysis -> Apply refuses (re-analyze). > 2 real markers -> confirm prompt; prompt expiry = No. Executor timeout -> "Apply timed out, clip state unknown", no retry loop.

## Tests (device/test/ui)
`ui_pure.test.mjs` T03 T04 T08 T09 T12 T21 T22 T23 T37 T41 T52 T53 T56 T57 T76 T100; `ui_panel.test.mjs` T01 T02 T05 T06 T07 T13 T15 T18 T20 T24 T27 T30-T36 T40 T42 T71 T75; `ui_apply.test.mjs` T10 T11 T16 T17 T50 T51 T54 T55 T58-T65 T72 T73; `observe.test.mjs` selection payload, T70 supervisor (fake clock); `patcher.test.mjs` (python generator: no "project" block, every route target exists).

## Bench
`node device/test/ui/bench_ui.mjs`: 200/500-item lists (render time, event-loop lag vs F8 loop), 20-item Insert all in FakeLom, 300-marker Apply, 1000 `review.changed` heap. Results in `bench.md`.

## Choices logged (R1-safe readings)
1. Audit list: F6 `/captures` has no `audit` filter; the device asks `needs_review=false&audit=true&limit=500` and filters `audit===true` itself (a service that ignores the param still gives a correct list, capped at 500).
2. Failed inserts: also fetched with `state=insert_failed` (a green whose insert failed has `needs_review` false on F6 today) and shown first.
3. A result whose `display.color_rgb` is not the spec colour of its level is refused (COLOR_MISMATCH). `result.green-all.json` is fixed to 4047616 (0x3DC300); a contract test (device T08 + service test_levels) checks colour against level for every example.
4. Wrong-green banner acknowledgement is in memory: it shows again after a Node restart (louder, not quieter).
5. Orphan matching: the last audio track whose name equals the failed insert's track name and that holds no clip. Rename + red only.
6. Apply labels are deduped per (clip_id, dimension, value): a repeated Apply posts nothing; a new value posts only the new dimension. A failed post is retried with the same review_id. **F17 interface item:** the service should also dedupe `source=apply` labels on (path, dimension, value), since a Node restart clears the device's memory.
7. The x2 or /2 label uses the same base as the clip name (`warp_bpm ?? value`), so the label and the clip agree. Picking the key the service already gave is not an override.
8. Lease TTL is never hard-coded: the poll's `ttl_s` (F6b), then `/status inserter.ttl_s`, then a 60 s fallback (brain and panel agree). An insert with `redelivery: true` first runs one cleanup op (`flag_orphan_track` for its track name); `find_clip_by_path` still dedupes a finished clip.
9. The device holds no absolute path: `node.script node_main.mjs`, a shim in `device/` that imports `src/node/main.mjs`. **F15 interface item:** copy `node_main.mjs` + `src/node/` beside the installed .amxd.
