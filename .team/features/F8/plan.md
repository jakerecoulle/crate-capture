# F8 plan: device brain (Node for Max)

Branch `team/f8-device-brain`. Spec §3.3, §5 (Node side), §6 F8, wave2-rulings F8 A1–A16, test-plan.md.
Owns only `device/src/node/{main,plan,client}.mjs` and `device/test/node/**`. No npm deps; Node 18 features only (A15).

## Files

| File | Role |
|---|---|
| `src/node/plan.mjs` | Pure. `validateEvent`, `planInsert`, `validateRequest`, constants (`LEVEL_RGB`, `COLOR_INDEX`, `NAME_MAX`). No I/O, no clock |
| `src/node/client.mjs` | `createClient({baseUrl, fetch})`: `poll`, `ack`, `status`, `health`, plus thin `captures/redeliver/dismiss/review/analyze` for F14. Typed errors `ServiceDown` / `ServiceError{status,code,retryable}` |
| `src/node/main.mjs` | `createBrain({client, lom, fsx, store, config, log})` → `{start, stop, registerUi, retry, takeOver, state}`; `createLomBridge(outlet)`; `loadInstanceId`; Max wiring when run by `node.script` |
| `test/node/*.test.mjs` | node:test. `fake_service.mjs` = real `http.createServer` implementing §3.3 (cursor, lease, ack, stale, long-poll wake) with fault switches. FakeLom from `test/lom/fake_lom.mjs` runs the real `lom.js` |
| `test/node/golden/*.ops.json` | Golden op list per valid `contracts/examples/valid/event.*.json` (+ synthetic green / red-stub / DRIFT_SEVERE events in `test/node/events/`) |

## plan.mjs

`planInsert(event, {clipPath?}) → {ok:true, request:{id, mode:"insert", ops}, ui} | {ok:false, error:{code,message}}`
- Ops (§5 order): `find_clip_by_path p`, `create_audio_track`, `set_track_name $track`, `create_audio_clip $track 0 p`, then if `warp.mode=="markers"`: `set_warping $clip 1`, `remove_existing_warp_markers $clip`, `add_warp_marker $clip b s`×n; then `set_clip_color $clip rgb`, `set_clip_name $clip`, `readback {level}`. `mode:"none"` → no warp ops (A2).
- `p` = `clipPath` override (realpath from main, A6) else `payload.clip_path`.
- Request id `ev<seq>` + `.<attempt>` from caller (main), so late results never match a new attempt.
- Rejections (all before any LOM op, code → ack `failed`):
  - `INVALID_EVENT`: missing/ill-typed field; level not exactly green|yellow|red (L03); non-green without reasons; `warp.mode` unknown; `mode=markers` with < 2 markers, non-finite, non-monotonic, gap < 1 ms, `sample_time` < 0 or > `clip_len_s`+2 ms (W01/02/04/10); `mode=none` with level green (W06); `clip_len_s` ≤ 0.
  - `WARP_PLAN_INVALID`: last marker `sample_time` ≠ `clip_len_s` ± 2 ms (A1, followup n1).
  - `COLOR_MISMATCH`: `color_rgb` ≠ the level's spec colour (A3).
  - `NAME_FLAG_MISMATCH`: yellow/red `clip_name` without `?`/`!`, or green with one (A4; clip name only, a song title may contain `?`).
  - `NOT_ABSOLUTE` (no leading `/`, `file://`, `~`), `BAD_PATH` (`..` or `.` segment, NUL, > 1024 chars, not `.wav`).
- Names (A12): control chars stripped, ≤ 64 code points; flag check runs on the sanitized name.
- `validateRequest(req)`: id non-empty string, mode `insert|apply`, ops array, every path arg absolute with no `..` segment. Used by the LOM bridge before **every** send (followup: missing id/mode, `..`).

## main.mjs: the loop

```
boot: log node version (A15); instance = loadInstanceId(~/Library/Application Support/crate-capture/device-id) (A11)
loop while running:
  flush pending ack (A9: no inserter poll until it lands; backoff on failure; 404/409/400 → drop + ERROR + UI)
  role = executorHung ? observer : mode            (A8/A10: never poll inserter with ops in flight)
  poll(role, instance, after=lastHandledSeq, timeout=25)   client abort at 35 s
    error → status "service down", backoff 1,2,5,10,10… s; reset after a success
  lease observer → status "observer", mode=observer; every 30 s GET /status: holder null / silent > 60 s / us → mode=inserter (V05)
  for ev in events (given order, dedupe seq within batch):
    review.changed → ui.onReviewChanged
    capture.insert, lease observer → never run ops (V01), ERROR log
    capture.insert → handleInsert
    other → WARNING + ui; no ack (see A14 below)
handleInsert(ev):
  stale !== false (true or missing, A7) → ack inboxed, ui.onInboxed; no LOM call
  validateEvent/planInsert → error → ack failed {code}
  fs.stat clip_path: missing / dir / 0 bytes → ack failed CLIP_MISSING (A13); realpath → plan path (A6)
  optional library root from /health `library_root` → outside → BAD_PATH
  result = lom.exec(request) with 15 s timeout
    timeout → ack failed EXECUTOR_TIMEOUT; executor marked hung until its late result arrives (A8)
  result.status inserted → verify readback (object, every check ok, realpath(file_path)==realpath(clip_path)) → ack inserted {readback} else ack failed READBACK_MISMATCH
  duplicate → ack duplicate {readback}; failed → ack failed {error, readback}; PREVIOUS_INSERT_FAILED etc. → ui.onInsertFailed({…, retry()}) (retry = POST redeliver force)
  ack is sent only after the lom result (which ends with the readback op)
```
- UI hooks are called fire-and-forget, wrapped in try/catch and never awaited (U02/U03). `registerUi(h)` replaces the previous hook set (U05) and returns an unregister function.
- Status strings for the patcher: `starting`, `ok`, `observer`, `service down`, `error`, `stopped`.
- Max wiring (only when `max-api` is importable): outlet `exec <json>` → `[v8 lom.js]`; handler `/lom/result <json>`; outlet `status <s>`, `ui <json>`; handlers `retry <id>`, `takeover`, `stop`. `uncaughtException` → post + `process.exit(1)`; the restart supervisor is F14's patcher (A16).

## Edge decisions / conflicts for the leader
- **A14 conflict:** ruling says ack unknown types as `ignored`, but `ack.v1` status enum has no `ignored`. I don't change contracts: the device logs + UI-warns and does not ack; F6 A4 already moves the cursor past non-insert events. Needs a contract decision if `ignored` is wanted.
- **A13:** no `/health` schema has a library root. The check runs only if `/health` returns `library_root`; otherwise recorded as a gap.
- **A11:** one file per machine means two devices in one Live set share an instance id. Only the lease protects; `find_clip_by_path` dedupes sequentially.
- K12 "retry markers once" lives in `lom.js` (it reconciles and retries); F8 maps its `WARP_FAILED`.

## Tests (`cd device && node --test test/node/*.test.mjs`; a directory argument fails on Node 24)
plan: O01 goldens, O02 purity, O03–O08, W01–W10, L01–L04, L09, P01–P06, G02/G03, M07 (every invalid example rejected).
brain (fake service + FakeLom running real lom.js): A01/K02 order, K01/K05–K07 (FakeLom faults), L05, S01–S05, F01/F02/F05/F06/F07/F08/F10/F11, A03–A07, V01–V05/V07, B01–B08, D01–D05 (T15), U01–U05, R05, M01–M04/M09.

## Bench
`node device/test/node/bench.mjs`: real HTTP fake service + FakeLom + brain. Scenarios: 50 inserts (latency p50/p95), stale batch of 20, observer, service restart mid-poll (time to recover), kill before ack → duplicate, two instances. Invariant: every capture acked exactly once with a final status; tracks == distinct inserted captures. Results in `bench.md`.

## Added during build
- The first poll after boot or an error uses `timeout=0`, so the status dot shows `ok`/`observer` at once instead of after 25 s.
- A 409 lease loss on an ack stops the rest of that batch (no more ops); the event goes to the holder.
- **For F6 / leader:** bench 8b shows that with a latest-wins lease, two Live instances double-insert (21 tracks for 20 captures). The device handles a sticky lease correctly (observer + takeover via `/status` when the holder is silent > 60 s). Recommend F6 make the lease sticky.

## After review R1 (leader rulings B1, B2, S1)
- B1: an ack rejected with a non-retryable 4xx (not 404 / ACK_CONFLICT / lease) is permanent for that seq: never re-run in Live; a repeat re-POSTs the stored ack after 1, 2, 4 … 60 s; ERROR `ACK_REJECTED` + `onError` alert; the watermark moves past it so later captures flow.
- B2: lease identity = `crypto.randomUUID()` per Node boot (`bootIdentity`); `device-id` is a log label only.
- S1: `checkReadback` compares the readback to F8's own plan (names, color_index for the level, realpath file, full marker set ±2 ms / 1e-6 beat with exactly one tail, last marker = `clip_len_s`).
- S2 /health re-read after boot and each recovery; S3 contiguous `after` watermark; S5 one lock for inserts and Apply, Apply refused while hung; S6 `device ready` / stale-after-pong resets a hung executor.
