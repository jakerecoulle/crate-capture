# F8 bench: device brain

Branch `team/f8-device-brain`, macOS arm64, Node v24.13.0 (CI uses Node 22). **Not run in Live**: no `process.version` from Node for Max yet (L90–L95 are pending for the leader / F20).

## 1. Unit tests
```
cd device && node --test $(find test -name '*.test.mjs' | sort)
ℹ tests 194  pass 194  fail 0   (~13 s; 108 of them are F8's in test/node/; after review R1)
```
Run 5 times serially and 4 times in parallel: no flakes.

Golden op lists (F8-O01), checked in at `device/test/node/golden/`:

| Golden | Source event |
|---|---|
| `event.capture-insert.ops.json` | `contracts/examples/valid/event.capture-insert.json` (yellow, 2 markers, last = `clip_len_s` 22.48) |
| `event.review-changed.ops.json` | `contracts/examples/valid/event.review-changed.json` → `null` (no ops) |
| `event.green-audit.ops.json` | `test/node/events/` green; **equals F2's Live-proven SELFTEST op list** for fixture 0 (test O01b) |
| `event.red-stub.ops.json` | red `warp.mode:none` (no `set_warping`, no markers, A2) |
| `event.red-drift-severe.ops.json` | red, 33 per-beat markers |

Each golden also passes `lom.js`'s own `validate()` and inserts on FakeLom (O01c). Regenerate with `node device/test/node/update_goldens.mjs`, then review the diff.

## 2. Loop bench (`node device/test/node/bench.mjs`)
Real HTTP FakeService (models §3.3: cursor, lease, ack rules, long-poll wake) + real `lom.js` on FakeLom + the brain with **production timings** (25 s poll, 15 s op timeout, backoff 1/2/5/10 s).

| # | Scenario | Result |
|---|---|---|
| 1 | 50 captures queued while Node was down (mixed levels) | 50 inserted, 50 tracks, 54 ms total (1.1 ms/event), 4 polls |
| 2 | 30 captures arriving while parked in the long-poll | append → ack p50 1 ms, p95 2 ms, max 2 ms; 0 poll errors |
| 3 | 20 stale events | 20 `inboxed` in 11 ms; **0 lom requests, 0 Live calls** |
| 4 | Service killed mid-poll, down 3 s, capture appended while down | status `service down`; ack `inserted` 2 ms after the service came back (worst case = the backoff cap, 10 s); 1 track |
| 5 | Backoff | 1, 2, 5, 10, 10 … s; reset after one good poll |
| 6 | T15: Node killed with acks in flight, 10 queued | restart (same instance): 1 `duplicate`, 9 `inserted`, **10 tracks** |
| 7 | DRIFT_SEVERE, 301 markers, whole loop | `inserted` in 82 ms; readback 302 markers (301 + tail) |
| 8a | Two Live instances, 20 captures, **sticky** lease | 20 tracks total (0 + 20), 0 × 409 |
| 8b | Two Live instances, 20 captures, **latest-wins** lease | **21 tracks** total (20 + 1): one capture inserted in both sets; 1 × 409 |

Session transcript (scenario 9): health, quick poll, poll, insert → ack `inserted` (7 readback checks), stale → `inboxed`, unflagged yellow name → `failed NAME_FLAG_MISMATCH` (no Live call), redeliver → `duplicate` (6 checks).
```
    0  GET /v1/health -> 200
    0  GET /v1/events?role=inserter&after=0 -> 200
    2  GET /v1/events?role=inserter&after=0 -> 200
    6  POST /v1/events/1/ack -> 200 inserted readback(7 checks)
    7  GET /v1/events?role=inserter&after=1 -> 200
    7  POST /v1/events/2/ack -> 200 inboxed
    7  POST /v1/events/3/ack -> 200 failed NAME_FLAG_MISMATCH
    8  GET /v1/events?role=inserter&after=3 -> 200
   11  POST /v1/events/4/ack -> 200 duplicate readback(6 checks)
```

## 3. Level → colour map
| Level | RGB sent (`plan.mjs LEVEL_RGB`) | `color_index` checked (lom.js `COLOR_INDEX`) | F2 SELFTEST 2026-12-21 |
|---|---|---|---|
| green | 0x3DC300 | 19 | 19 |
| yellow | 0xFFE600 | 59 | 59 |
| red | 0xFF3636 | 14 | 14 |
Test O07 parses `COLOR_INDEX` out of `lom.js` and asserts `plan.mjs` equals it and that the three are distinct. L05 swaps a palette entry: ack `failed`.

## 4. Timeout path (A8)
Test F05/F06: op timeout 150 ms on a hung bridge → ack `failed EXECUTOR_TIMEOUT`, status `error`, every later poll is `role=observer` until the late result. The late result arrives (`inserted`, surfaced via `onLateResult`), the executor is idle again, a redeliver acks `duplicate`, 1 track.

## 5. Rejections happen before any Live op
Plan tests W01–W10, L03/L04/L09, P01–P05 check the planner; brain tests O11, F07, P04, P07 and the transcript show `lom.sent` / `fake.calls` stay empty for rejected events. Codes: `INVALID_EVENT`, `WARP_PLAN_INVALID` (last marker ≠ `clip_len_s` ± 2 ms), `COLOR_MISMATCH`, `NAME_FLAG_MISMATCH`, `NOT_ABSOLUTE`, `BAD_PATH`, `CLIP_MISSING`, `INVALID_REQUEST` (bridge: missing id/mode).

## 6. Decisions on A1–A16 (rulings applied)
| # | Done |
|---|---|
| A1 | `clip_len_s` required; last marker must match within 2 ms → else `WARP_PLAN_INVALID` |
| A2 | `mode:none` → no `set_warping`/marker ops; lom.js then skips the warping check; green+none rejected |
| A3 | `color_rgb` ≠ level colour → `COLOR_MISMATCH` |
| A4 | clip name only: yellow/red need `?` or `!`, green has neither → `NAME_FLAG_MISMATCH` (a `?` in a song title is fine) |
| A5 | strict (lom.js readback) |
| A6 | Node `realpath`s the clip, sends the canonical path, and re-checks `realpath(readback.file_path)` |
| A7 | `stale` missing → `inboxed` |
| A8 | `EXECUTOR_TIMEOUT`; executor hung until the late result; observer polls meanwhile |
| A9/A10 | pending ack blocks all polling; no poll while ops run |
| A11 | amended by B2: lease identity is random per boot; `~/Library/Application Support/crate-capture/device-id` is a log label only |
| A12 | control chars stripped, 64 code points; flag check on the final name |
| A13 | `fs.stat` (missing / dir / 0 bytes → `CLIP_MISSING`); library root used **only if** `/health` returns `library_root` |
| A14 | **Not applied as written**: `ack.v1` has no `ignored` status. Unknown types are logged + UI warning, not acked (F6 A4 moves the cursor past them) |
| A15 | boot logs `process.version`; Node 18 APIs only (fetch, AbortController) |
| A16 | `uncaughtException` → post + exit 1; SIGTERM → clean stop; restart supervisor is F14's patcher |

## 7. Pending (Live rows, not run)
F8-L90 … L95 and SELFTEST rows 13/14. Patcher wiring needed (F14 owns the `.amxd`): `[node.script main.mjs @autostart 1]` → `[route exec status ui instance]`; `exec` → `[prepend exec]` → `[v8 lom.js v8]`; lom outlet → `[route /lom/result]` → `[prepend /lom/result]` → node.script.

## 8. After review R1
- B1 (scaled 100×, `rejectBackoffMs` 10–600 ms): a service that answers every ack with 400 and always redelivers got ≤ 10 ack requests per scaled minute (≈ 6 expected: 0, 1, 3, 7, 15, 31 s unscaled), **1** Live run, < 40 polls. Before the fix the reviewer measured 4087 Live scans in 2 s.
- B2: two device copies, same device-id file, one Live set, sticky lease: one `ok`, one `observer`, 5 captures → 5 tracks, 0 × 409.
- Bench rerun with the sticky default: unchanged numbers (scenario 8 sticky 20 tracks / latest 21).
- Flake check: F8 suite run 6× in parallel, all green after making two UI assertions wait instead of race.
