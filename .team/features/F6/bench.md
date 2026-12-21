# F6 bench: service core, event log, stub pipeline

Branch `team/f6-service-core`. Mac (arm64, APFS), Python 3.12 via uv, 2026-12-21.
Every run uses a fresh tmp `HOME` (the real `~/Music` and `~/Library` are never touched).

## 1. Test suites

| Command (from `service/`) | Result |
|---|---|
| `CRATE_CI=1 uv run --frozen pytest -q tests/unit/api tests/integration/events` | **287 passed** (244 unit/api + 43 integration/events; after the review R1 fixes), 35 s |
| `CRATE_CI=1 make test` (whole service, `-m "not slow and not mac"`) | 963 passed, 22 deselected |
| `make lint` | ruff check + format clean |

The integration suite includes 7 tests that start a real `crate-capture serve` subprocess and SIGKILL it at named
points (`CRATE_FAULT=upload_mid|after_rename|after_commit|stub_analyzing|after_event_append`).

## 2. Bench script

`uv run --frozen python ../.team/features/F6/bench_f6.py` (`--quick` for a short run). Real uvicorn on an
ephemeral port, real HTTP (httpx), real files.

### 2.1 Persist-before-ack under random SIGKILL (10 rounds)

Each round: 12 captures of 60 s (17 MB each) uploaded back to back; the service is SIGKILLed at a random time in
0.05–1.2 s; then restarted, every capture is re-uploaded (what the extension outbox does), and a fake device polls
and acks everything.

| Round | 2xx before kill | Rows after kill | Acked but lost | Wrong bytes | Partial tmp left | Retry codes | Delivered / distinct |
|---|---|---|---|---|---|---|---|
| 1 | 12 | 12 | 0 | 0 | 0 | 200×12 | 12 / 12 |
| 2 | 12 | 12 | 0 | 0 | 0 | 200×12 | 12 / 12 |
| 3 | 9 | 9 | 0 | 0 | 1 | 200×9, 202×3 | 12 / 12 |
| 4 | 5 | 5 | 0 | 0 | 0 | 200×5, 202×7 | 12 / 12 |
| 5 | 1 | 1 | 0 | 0 | 1 | 200×1, 202×11 | 12 / 12 |
| 6 | 12 | 12 | 0 | 0 | 0 | 200×12 | 12 / 12 |
| 7 | 9 | 9 | 0 | 0 | 1 | 200×9, 202×3 | 12 / 12 |
| 8 | 12 | 12 | 0 | 0 | 0 | 200×12 | 12 / 12 |
| 9 | 7 | 7 | 0 | 0 | 1 | 200×7, 202×5 | 12 / 12 |
| 10 | 12 | 12 | 0 | 0 | 0 | 200×12 | 12 / 12 |

Summary: **0 acked-but-lost, 0 rows with wrong bytes, 0 duplicate events, every capture `inserted` exactly once,
the tmp dir was empty after every restart, upload order preserved in all 10 rounds.** Rows after the kill always
equal the 2xx count: nothing was acked without a row, and no row appeared without its fsynced file.

Deterministic fault points (integration tests, real subprocess):

| Point | After restart |
|---|---|
| `upload_mid` (1 MB into the body) | no row; the partial `.part` is swept at start (log `swept partial uploads count=1`); re-upload 202 |
| `after_rename` (file placed, DB not committed) | no row; re-upload 202 (the row-less `buffer.wav` is replaced) |
| `after_commit` (row committed, no response sent) | re-upload → 200 `duplicate:true`; exactly one event |
| `stub_analyzing` (attempts committed, work not done) | requeued; `delivering` with `attempts=2`; exactly one event |
| `after_event_append` (event committed, worker killed) | the next poll returns the event; after a second restart the same event bytes again; ack `duplicate` → `inserted`; a fresh device then gets `[]` (T16) |

Fault injection in-process (unit tests): `_fsync`, `_rename`, `_fsync_dir` or the DB commit raising → 500
`INTERNAL` (retryable), no row, no file left, retry 202. Call order trace (P08):
`sha+header → fsync(file) → rename → fsync(dir) → meta.json (fsync, rename, fsync dir) → DB commit → 202`.
On macOS `fsync` is `F_FULLFSYNC` and SQLite runs with `fullfsync=ON` (see decisions).

### 2.2 Ordering

200 captures of 5 s, uploaded sequentially, **with two service restarts during the upload**: 200 events, seqs
strictly increasing, capture order of the events == upload order, all 200 `inserted`, 0 unacked. Upload wall
12.4 s (62 ms per capture including both restarts).

### 2.3 Restart cursor

10 captures; the device acks seqs 1, 2, 3, 5, 7; SIGKILL; restart; a *new* device polls with `after=0`.

| | |
|---|---|
| cursor before kill | 3 (first unacked insert is 4) |
| redelivered to the fresh device | `[4, 6, 8, 9, 10]` = exactly the unacked ones |
| cursor after those are acked | 10 |
| another fresh device, `after=0` (T16) | `[]` |

### 2.4 Big uploads (180 s ring buffer)

| Audio | Bytes | POST → 202 | POST → event in a parked poll | Service RSS before → peak |
|---|---|---|---|---|
| 180 s 48 kHz stereo s24 | 51.8 MB | 0.106 s | 0.139 s | 66.5 → 70.5 MB |
| 180 s 96 kHz stereo s24 | 103.7 MB | 0.186 s | 0.219 s | 70.6 → 76.1 MB |

The body streams to `.tmp` (sha256 while writing); RSS grows by < 6 MB for a 104 MB upload.

### 2.5 Long-poll wake

- In-process (TestClient, 20 trials per role, event appended from another thread): inserter max **9.0 ms** (median
  4.6), observer max **7.3 ms** (median 5.1). Spec: < 100 ms. 10 parked waiters all wake on one append.
- Real server, 20 trials, 1 s capture: POST start → parked poll returns, max 55.7 ms (median 51.9); 202 → event
  (stub cut + full fsyncs + txn + wake) max 28.1 ms.
- Missed-wakeup race (append between the query and the park, injected): delivered at once, not at the timeout.

### 2.6 `/status` cost (N09)

10 000 captures and 10 000 events: `/status` max 4.9 ms (median 1.5); `GET /captures?needs_review=true&limit=50`
max 13.8 ms.

### 2.7 Fake-device transcript (abridged from the bench output)

```
GET  /v1/status                      200 counts {}, needs_review {red 0, yellow 0}, warnings [STUB_PIPELINE, ALERTS_NOT_IMPLEMENTED]
GET  /v1/ready                       200 ok, pipeline "stub", checks db/library/disk/models/worker
POST /v1/captures (no device yet)    202 received
A    GET /v1/events?role=inserter    200 lease inserter; seq 1 "?? BPM · ?? key !" red, created_offline true, stale true
B    GET /v1/events?role=inserter    200 lease observer, no events (sticky lease: A keeps it)
B    POST /v1/events/1/ack inboxed   409 NOT_LEASE_HOLDER
A    POST /v1/events/1/ack inboxed   200
GET  /v1/captures?state=inboxed      200 [state inboxed, level red, needs_review true]
POST /v1/captures/{id}/redeliver     202 {seq 2}  (force true)
A    GET /v1/events                  200 seq 2, created_offline false, stale false, clip_len_s 4.0
A    POST /v1/events/2/ack inserted  200
GET  /v1/status                      200 counts {inserted 1}, needs_review {red 1}, inserter A,
                                         last_errors [ALERT_FAILED "red capture not notified: ?? BPM · ?? key !"]
```

## 3. R1 evidence for the stubs (test plan R1-5, A10)

- `alerts.notify` (stub) logs WARNING `alert channel not implemented (F13): user NOT notified` and returns `False`
  for yellow/red. The caller records `ALERT_FAILED` in `/status.last_errors` for every such capture. It never
  reports success.
- `sync` (stub) copies nothing; `sync_backlog` is 0 with no `sync_dir`, and counts every unsynced capture once a
  `sync_dir` is configured (plus a `SYNC_NOT_IMPLEMENTED` warning).
- `/health` and `/ready` carry `"pipeline": "stub"`; `/ready.checks.models.detail` says every capture is red;
  `/status.warnings` lists `STUB_PIPELINE` and `ALERTS_NOT_IMPLEMENTED`.
- Every stub capture is red `ANALYZER_UNAVAILABLE`, `needs_review` true, named `?? BPM · ?? key !`, `warp.mode none`.
  `capture_health.peak == 0` gives red `SILENT_CAPTURE` + `ANALYZER_UNAVAILABLE` (ruling A8).

## 4. Rulings applied (A1–A11) and my decisions

| # | How |
|---|---|
| A1 | `Library.write_region`: frame-exact byte slice of the data chunk, same `fmt` chunk; a test compares it with `soundfile` (`np.array_equal`). F12 swaps in F7's `cut.py` through `AppContext.cut_clip` |
| A2 | fsync(dir) after every rename, before 202 |
| A3 | Parser accepts PCM s16/s24, float32, mono/stereo, EXTENSIBLE; else 415. Meta must still say `pcm_s24le`, so an s16/f32 body with s24 meta is 422 `AUDIO_MISMATCH` |
| A4 | Cursor covers every type: `min(first unacked insert − 1, highest seq delivered to the holder)` |
| A5 | First ack wins; same status 200; different 409 `ACK_CONFLICT` |
| A6 | `needs_review` = every unreviewed yellow/red, any state; dismiss doesn't clear it |
| A7 | Redeliver while an insert is unacked returns that seq (same event bytes) |
| A8 | Stub sets `SILENT_CAPTURE` from `peak == 0` |
| A9 | Host must be `127.0.0.1:<port>` or `localhost:<port>`, else 421 `MISDIRECTED`; Origin exact match, else 403 |
| A10 | `pipeline: "stub"` in `/health`, `/ready`, `/status`; `warnings` in `/status` |
| A11 | UPPER_SNAKE everywhere |
| D1 | 500 `INTERNAL` (retryable) for storage failures and bugs, always `error.v1`, recorded in `last_errors` |
| D2 | Lists are oldest first; `limit` 1..500 (over 500 is capped, < 1 is 400) |
| D3 | Redeliver from `inserted` needs `force:true`; other states accept either |
| D4 | An observer polling with `after=0` starts from now (no `review.changed` history) |
| D5 | Meta whose only schema error is `audio.format` → 415 (docs/contract.md) |
| D6 | Allowed Origin = the extension only. Same-origin POSTs from `/label` (F17) will need F17 to add its origin |
| D7 | On macOS, fsync = `F_FULLFSYNC` and SQLite `fullfsync=ON`: plain `fsync` stops at the drive cache, so a power cut could lose an acked capture. Cost ≈ 30 ms per upload |
| D8 | Lease is **sticky** (cross-feature ruling, after F8 bench 8b showed 21 tracks for 20 captures with latest-wins): the holder keeps it until silent > 60 s; any other inserter poll is an observer and gets 409 on ack. Test `test_two_live_devices_race_20_captures_exactly_20_inserts`: two devices polling concurrently, 20 captures → exactly 20 inserts, all in one set (5/5 runs). Poll timeout is capped at 30 s (< the 60 s lease). There is no release call: a closed device frees the lease after 60 s |
| D9 | `ack` on a `review.changed` seq → 404 (`NOT_FOUND`: no insert with that seq) |
| D10 | The `reviews` table is created by F6's migration so F17 needs none |

## 5. Known weaknesses / not covered

- **Unacked inserts are re-sent on every inserter poll, whatever `after` says** (so a lost ack can never lose an
  event). A device that polls while an op list runs gets the same event again; F8 must not (rulings A9/A10).
- Lease handover (review N2): a holder that is silent for more than 60 s during one op list loses the lease, so a second Live instance can get the same insert. F8 should treat its own 409 on an ack as "maybe duplicated".
- SIGTERM with a parked long-poll takes ≈ 6 s (uvicorn's 5 s graceful timeout); polls are not woken at shutdown.
- A crash between rename and commit leaves a row-less `buffer.wav`; it is replaced on retry, but if the extension
  never retries, the folder stays and nothing reports it (F15 `doctor` could).
- Stale/lease/offline use the wall clock (they must survive restarts); clock jumps (C11) are not tested.
- Not automated here: C02 (two services on one state dir), C10 (disk full mid-upload), C12 (2-minute soak),
  H01 hypothesis interleavings, L03 log rotation, X01–X06 (need F3/F8/F9/F7).
- Tests share a `StarletteDeprecationWarning` (httpx in the TestClient) from the pinned FastAPI; harmless.
