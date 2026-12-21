# F6 review (R1): service core, event log, stub pipeline

Reviewer: peer developer. Branch `team/f6-service-core` @ 6b1e35b, diff `main...HEAD` (31 files, +5260).

**Verdict: CHANGES REQUESTED.** One blocking bug. The rest is solid.

## What I ran

- `CRATE_CI=1 uv run --frozen pytest -q tests/unit/api tests/integration/events`: **272 passed, 0 skipped**, 36 s. That includes the 7 real-subprocess SIGKILL tests in `test_f6_chaos.py`: C01, C03, C04, C05, E24/C07, C08 and A01.
- A probe script (scratchpad, not committed) that used the branch's own `tests/unit/api/helpers.py` and covered three things:
  - the head-of-line case below;
  - Host header variants: `evil.com:47823`, a bare `127.0.0.1` and a trailing space all get 421; `localhost:47823` gets 200;
  - `Origin: null`, which gets 403.

## Hunt checklist

| Hunted for | Result |
|---|---|
| An acked capture lost on a crash | None under SIGKILL. The 202 is sent only after the file fsync, the rename, the dir fsync, meta.json and the DB commit (`synchronous=FULL`, `fullfsync=ON`, `F_FULLFSYNC`). A power-loss gap remains: S2. |
| A duplicate insert | None found. There is at most one unacked insert per capture (`redeliver` returns the pending seq; `recover` re-appends only if none is pending). Ingest is serialised by `ingest_lock`, so the same id returns 200 duplicate. The sticky lease is tested with two devices and 20 captures, giving exactly 20 inserts. The one residual window is a lease-expiry handover: N2. |
| A red that never surfaces | **B1**: a capture that keeps failing stays `received` forever and blocks every later capture. Dismiss keeps `needs_review` (A6, tested in `test_reads.py:134`). A failed ack sets red `INSERT_FAILED`, `needs_review=1` and raises an alert. |
| SILENT_CAPTURE skipped at ingest | Implemented, but in the stub, not at ingest: S1. |
| `/ready` ok with a stub and no warning | Acceptable. `/ready` and `/health` carry `"pipeline":"stub"` and the models check says so; `/status.warnings` has `STUB_PIPELINE` (A10). |
| A Host/Origin bypass (DNS rebinding) | None. The Host check is exact-match on `127.0.0.1:47823` and `localhost:47823`, and the Origin allow-list holds the extension only. N3 is a minor gap. |
| A non-UPPER_SNAKE error code | None. Every `ApiError`, `EventError`, `errors` row and mapped Starlette code matches `^[A-Z][A-Z0-9_]+$`, and the device `last_error.code` is schema-validated in the ack. |
| An event that fails event.v1 (`clip_len_s`) | None on current paths: tests validate events in `test_core.py:180`, `test_reads.py:101`, `test_smoke_f6.py:16` and `test_f6_event_log.py:56`. There is a latent `clip_len_s: 0` risk: N1. |

## Blocking

### B1. A capture that cannot be finalised blocks the whole pipeline forever, and its red never surfaces

`pipeline_stub.py:125-131`, `171-174`, `110-112`.

When `attempts >= 3`, `process_next` calls `_prepare(..., cut=False)`. If `clip.wav` doesn't exist, that reads `buffer.wav` (`_wav_seconds`), then writes `analysis-n.json`. **Any exception there** propagates out of `process_next`. The cause can be a missing or unreadable `buffer.wav`, or `write_json` failing on that folder. Nothing on this branch catches it:

- `_run` only logs it, sleeps and picks **the same oldest `received` row** again, for ever;
- no `errors` row is written;
- the capture never reaches `analysis_failed` or `delivering`;
- every capture uploaded after it stays `received`.

Reproduced as follows:

1. Make `cut_clip` raise and delete A's `buffer.wav`.
2. Upload B.
3. After 4 s the counts are `{'received': 2}` and `needs_review` is `{red:0, yellow:0}`.
4. 71 `stub pipeline iteration failed` tracebacks had been logged, and `/ready` still said `ok: true` with the worker "running".

This breaks I1 (each capture ends in exactly one final state) and R1 (a red always surfaces). It also halts delivery for everything after it. Ways to reach it:

- the user deletes or moves a capture folder;
- the folder is lost on power loss (S2);
- a DB COMMIT that reports an I/O error but actually landed, after `remove_placed` (`api/captures.py:206-208`) has already deleted the file.

Fix:

- The final-failure branch must not depend on the audio. Take `clip_len_s` from the meta (`region` frames ÷ `sample_rate`), or from `audio.frames` if no clip exists.
- Put the `analysis-n.json` write in a `try` that still commits the red result.
- As a backstop, if a pick raises, record an `errors` row and stop it being picked first. For example, bump `attempts` and move to `analysis_failed` with a red result that has no file.
- Add a test: delete `buffer.wav` before the first pick, upload a second capture, and assert that A gets a red event (`ANALYSIS_FAILED`, `needs_review`) and B is delivered.

## Should fix

### S1. `SILENT_CAPTURE` lives in the module F12 deletes

`pipeline_stub.py:137-142`.

Ruling A8 says F6 sets it **at ingest**. It is set at stub-analysis time instead, and the stub's docstring says F12 deletes this module. If F12 forgets it, a silent capture gets analysed. F7 A6 recomputes the peak from the samples, so a capture whose meta peak is 0 is still caught. A meta peak of 0 with non-zero samples (a client bug) would then go through analysis instead of being red with no analysis.

Fix: move the decision into a pipeline-neutral helper that both pipelines must call, such as `ingest_system_reasons(meta) -> tuple[str, ...]` in `store/captures.py` or `scoring`. Record it in a column at ingest, or call it from `_commit`. Also add a one-line contract test that F12 inherits.

### S2. A new capture folder's own directory entry is never fsynced

`library.py:249-252`.

`cdir.mkdir(parents=True)` creates `YYYY/MM/<id>/`, and `<id>` is new for every capture. Only `cdir` itself is fsynced, which persists the `buffer.wav` entry. `MM/`, the folder that holds the `<id>` entry, is never fsynced, and neither is `YYYY/` when a new month starts.

POSIX allows losing `<id>` on power loss while the DB row, which is committed and fully synced, survives. The capture was acked, so that is acked-but-lost, and B1 then makes it block the pipeline. APFS with `F_FULLFSYNC` probably commits the whole container transaction, so this is likely theoretical on the target Mac. Ruling A2's intent and the CI filesystem still argue for the two-line fix: fsync each newly created ancestor, or simply `cdir.parent`, after the mkdir. Add it to the P08 call-order trace.

### S3. With the stub, every capture writes `ALERT_FAILED`, so `/status.last_errors` (10 rows) is all `ALERT_FAILED`

`app.py:92-98`, `118-123`.

After 10 captures, a real `INGEST_FAILED`, `REJECTED_TRANSITION` or `ANALYSIS_ATTEMPT_FAILED` is pushed out of the only list the user and `doctor` see. `/status.warnings` already says `ALERTS_NOT_IMPLEMENTED`.

Fix, either of these:

- coalesce: at most one `ALERT_FAILED` row per 10 min or per N captures, with a count in the message;
- have `last_errors` show the newest row per code.

Keep R1-5's visibility either way. This matters after F13 too: a broken osascript would flood the list the same way.

## Nits

- **N1.** `events.py:350`: `clip_len_s=row["clip_len_s"] or 0.0`. A row with a result but no `clip_len_s` would emit `clip_len_s: 0`, which fails event.v1 (`exclusiveMinimum: 0`). Every current path sets it. F12 might not. Raise instead of defaulting, or validate the payload with `contracts.validate("event", …)` in `append_insert` behind a debug flag.
- **N2.** Lease handover: `events.py:161`, `287-288`. If the holder runs one op list for more than 60 s with no poll or ack, a second Live instance takes the lease and gets the same unacked insert. The first instance's ack then gets 409 `NOT_LEASE_HOLDER`, so one insert lands twice, in two sets. This is rare and inherent to at-least-once delivery. It should be documented for F8: the device should treat its own 409 on an ack as a "maybe duplicated" warning.
- **N3.** A drive-by web page can `<img src="http://127.0.0.1:47823/v1/events?role=inserter&instance=…">`. That is a no-cors GET, so no Origin header is sent and the Host is correct. While Live is closed, it takes the lease and refreshes `last_poll_at`. Events then stop being marked `created_offline` and are auto-inserted instead of going to the Inbox, and the real device stays an observer for up to 60 s. Fix: reject `Sec-Fetch-Site: cross-site` or `Sec-Fetch-Mode: no-cors` on `/v1/events`. The device (Node) sends neither.
- **N4.** `app.py:162-164`: the lifespan sweeps `.tmp` and runs `recover()` (`analyzing → received`) **before** uvicorn binds. A second instance started on the same state dir would sweep the live instance's in-flight `.part` files and requeue its analyses, then fail to bind. That could be `make dev` while launchd runs, or a KeepAlive race. Nothing is lost, because uploads 500 and retry and the CAS catches the requeue. Still, take an `flock` on `state_dir/service.lock` first and exit if it is held (test plan C02 is listed as not automated).
- **N5.** `api/events.py:47`: every long-poll iteration does a `BEGIN IMMEDIATE … COMMIT` with `fullfsync=ON` **on the event-loop thread**, just to update `instances.last_seen_at`. That costs about 10–30 ms of a blocked loop per poll and per wake, multiplied by the number of pollers. Do it with `asyncio.to_thread`, or keep `last_seen` in memory and write it at most once every few seconds. `post_ack`, `redeliver` and `store.ping()` in `post_capture` block the loop the same way.
- **N6.** `/ready` has no `warnings` field. A10 is met, but F15's smoke and `doctor` will read `/ready`. Add `warnings:["STUB_PIPELINE"]` there too so nobody ships the stub to the Mac by mistake.

## Good

- Persist-before-ack order is traced and fault-injected (P08).
- The CAS table covers all 64 edges, and `transition()` is the single writer.
- The cursor and E08 logic are careful.
- The ack conflict and superseded-ack handling are right.
- The SIGKILL chaos tests use a real subprocess.
- The two-device sticky-lease race test is a good regression guard for the F8 bench result.

## Author response (R1 fixes)

| Item | Status | What changed |
|---|---|---|
| B1 | **Fixed** | `pipeline_stub.py`: `buffer.wav` is checked first. If it is missing, corrupt or truncated (`OSError`, `UnsupportedAudio`, `AudioMismatch`), the capture is finalised at once (attempt 1). Other failures retry, and the third one finalises the capture as red `ANALYSIS_FAILED`. `_finalize` never reads audio: `clip_len_s` comes from `clip.wav` if it exists, else from the meta region, and a failed `analysis-<n>.json` write is logged but does not stop the commit. Every finalised capture gets `last_error`, a `last_errors` row, an insert event, `needs_review` and an alert, and the queue moves on. `/ready` gains a `queue` check: 503 "degraded" while a capture has waited more than `stuck_after_s` (60 s) **and** the pipeline has finished nothing for that long, so a busy queue that is moving is not flagged. The result's system reason is `BUFFER_UNREADABLE`; the leader registered it on main. Tests: `test_review_fixes.py::test_b1_*` (deleted, corrupt and truncated buffer → red, and the next capture is delivered; final failure with no audio and an unwritable folder; /ready degraded). |
| S1 | **Fixed** | `store.captures.ingest_reasons(meta)` runs at ingest and is stored in the new column `captures.ingest_reasons` (migration 002). The stub only passes it on; F12 must do the same. Contract test: `test_s1_ingest_reasons_are_set_at_ingest`. |
| S2 | **Fixed** | `place_buffer` fsyncs the parent folder of every folder it creates (`<id>`, `MM`, `YYYY`). The P08 trace asserts it. |
| S3 | **Fixed** | `ALERT_FAILED` is coalesced into one row with `count` and `first_at`; `at` is the last time seen, and the row moves to the top. `last_errors` items carry `count` and `first_at`. |
| N1 | **Fixed** | `payload_for` raises if `clip_len_s` is missing or ≤ 0. |
| N2 | Argued/documented | This is inherent to at-least-once delivery. F8 should treat its own 409 `NOT_LEASE_HOLDER` on an ack as "maybe duplicated" and warn. It is in bench.md's known weaknesses. |
| N3 | **Fixed** | `/v1/events*` with `Sec-Fetch-Site: cross-site` or `same-site` gets 403 `FORBIDDEN_ORIGIN`. Node sends no `Sec-Fetch-*`, and the extension never calls `/events`. |
| N4 | **Fixed** | The lifespan takes `flock(state_dir/service.lock)` before the sweep and the requeue. A second service raises `AlreadyRunning`. |
| N5 | **Fixed** | The DB work of long-polls, acks, redeliver and the ingest ping runs in `asyncio.to_thread`. |
| N6 | **Fixed** | `/ready` carries `warnings` (`STUB_PIPELINE`, …). |
| Leader | Done | `/health.library_root` is the absolute, resolved library path (F8, A13). No contract schema covers `/health`, so no contract change. |

**For the leader:** register `BUFFER_UNREADABLE` as a red system reason in F5's `scoring/rules.py` REASONS and in `docs/confidence.md`. Meaning: "buffer.wav missing or unreadable; finalised red without analysis". Once that row lands, F6's test checks for it automatically.

## Re-review (R2) at f3c0f22

**Verdict: APPROVE.**

### What I ran

- `CRATE_CI=1 uv run --frozen pytest -q tests/unit/api tests/integration/events tests/unit/scoring`: **687 passed**, including the SIGKILL chaos tests.
- The B1 probe again, in three modes. Each mode used captures A and B, with the worker parked, A's `buffer.wav` damaged, then the worker restarted.

| A's buffer | A | B | Events (event.v1-valid) | needs_review |
|---|---|---|---|---|
| deleted | `delivering`, red `BUFFER_UNREADABLE` | `delivering`, red `ANALYZER_UNAVAILABLE` | 2 | red 2 |
| corrupt RIFF header | same | same | 2 | red 2 |
| truncated to half | same | same | 2 | red 2 |

### Status of each finding

- **B1: fixed.**
  - `_finalize` no longer reads the audio: `clip_len_s` comes from the meta region, and a failed analysis-file write doesn't stop the commit.
  - An unreadable buffer finalises at once.
  - A DB error is recorded as `PIPELINE_ERROR`.
  - `/ready` has a `queue` check that reports degraded when the queue has made no progress for longer than `stuck_after_s`.
  - Covered by `test_review_fixes.py`.
- **S1: fixed.** `ingest_reasons(meta)` is stored at ingest (migration 002 is additive), and the stub and F12 both read it.
- **S2: fixed.** `place_buffer` fsyncs the parent of every folder it creates.
- **S3: fixed.** `ALERT_FAILED` is coalesced into one row with `count` and `first_at`. These are extra fields; status.v1 doesn't forbid them.
- **N1–N6: done.**
  - N1: `payload_for` raises when there is no `clip_len_s`.
  - N3: `Sec-Fetch-Site` cross-site or same-site on `/v1/events` gets 403.
  - N4: a `flock` is taken before the sweep and the requeue.
  - N5: DB work is moved off the event loop with `to_thread`.
  - N6: `/ready` now has `warnings`.

### Residual nit (no change needed now)

When `buffer.wav` is missing and no `clip.wav` exists, the `BUFFER_UNREADABLE` event's `clip_path` points at a file that doesn't exist. The device's insert then fails, so the capture ends `insert_failed`. It stays red and counted, which is correct, but it costs one round-trip. F12 could send such captures straight to the Inbox.
