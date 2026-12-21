# F6 plan: service core, event log, stub pipeline

Branch `team/f6-service-core` (from main a015c20, which has F0–F5, the F6 test plan, the wave-2 rulings and `event.clip_len_s`).
Inputs: spec §3.1, §3.3, §3.4, §6 F6, amendments B1/m5/T17, wave-2 rulings F6 A1–A11, test plan `.team/features/F6/test-plan.md`.

## Files (all F6-owned)

| File | What |
|---|---|
| `config.py` | `Config` (frozen dataclass), `load_config(env=os.environ)`. State dir `$CRATE_CAPTURE_HOME` or `~/Library/Application Support/crate-capture`; `config.toml` there (optional; invalid → `ConfigError`, never silent defaults). Library default `~/Music/crate-capture/library`; refuses any path under `~/Music/library`. Host fixed `127.0.0.1`, port 47823, stale_after_s 7200, offline_window_s 60, lease_timeout_s 60, max_audio_bytes 256 MiB, disk_min_bytes 2 GB, extension id, events retention 30 d |
| `logging.py` | JSON-lines logging: `service.jsonl` rotating 10 MB × 5 under the log dir, `capture_id` key on every line |
| `store/db.py` | `Store`: one SQLite connection (WAL, `busy_timeout`), an `RLock`, `tx()` = `BEGIN IMMEDIATE … COMMIT`; numbered migrations from `store/migrations/NNN_*.sql` |
| `store/migrations/001_init.sql` | `captures`, `events`, `cursors`, `instances`, `errors`, `reviews` (for F17, so F17 needs no migration) |
| `store/captures.py` | The **only** writer of `captures.state`: `transition(conn, id, frm, to, **cols)` = `UPDATE … WHERE capture_id=? AND state=?`; 0 rows → `TransitionError` + ERROR log + `errors` row. `ALLOWED` edge table (§3.4). `set_result()` writes `result` and `level` from the same dict (S04). Row → `capture.v1` serializer |
| `library.py` | Write-once library. `Library.ingest_tmp()`, `commit()` (fsync file → rename → fsync dir), `sweep_tmp()`, WAV header parser (`wav_info`: PCM s16/s24/f32, mono/stereo, EXTENSIBLE; else `UnsupportedAudio`), `write_region()` (frame-exact byte slice, the stub's own slicer, ruling A1), `write_json()` |
| `events.py` | `EventHub` (thread-safe wake for parked long-polls), `append_insert()`, `poll()`, `ack()`, lease and cursor logic, stale/offline flags, retention prune |
| `pipeline_stub.py` | `StubPipeline` (implements the `Pipeline` protocol in `app.py`): picks `received` captures in arrival order; attempts+1 committed first; cuts `clip.wav`; `failure_result("ANALYZER_UNAVAILABLE")` (or `SILENT_CAPTURE` when `peak == 0`, ruling A8); result file + DB result + insert event in one txn; attempts==3 → `ANALYSIS_FAILED` |
| `alerts.py`, `sync.py` | No-op stubs that **do not pretend**: `alerts.notify()` logs WARNING "alert channel not implemented" and returns False (caller records `ALERT_FAILED`, D7); `sync.backlog()` returns 0 when no sync dir is configured |
| `app.py` | `create_app(config, *, pipeline=None, clock=None)`. Lifespan: open store, migrate, sweep tmp, recover `analyzing → received`, re-append missing events for `delivering` rows, prune events, start pipeline. Middleware: Host check (421), Origin check (403). Error handlers → `error.v1`. Auto-includes every `api/*` module's `router` |
| `api/captures.py` | `POST /v1/captures` (streaming multipart), `GET /v1/captures/{id}`, `GET /v1/captures`, `GET /v1/captures/{id}/audio/{clip,buffer}`, `POST …/redeliver`, `POST …/dismiss` |
| `api/events.py` | `GET /v1/events`, `POST /v1/events/{seq}/ack` |
| `api/health.py` | `GET /v1/health`, `/v1/ready`, `/v1/status` |
| `cli.py` | `crate-capture serve` (127.0.0.1 only), `fetch-models` (F4's `ensure_model`), `doctor`/`reindex` → "not implemented (F15)" exit 2 |

## Data flow

```
POST /captures ── stream parts ──► library/.tmp/<id>.<rand>.part (sha256 while writing, size cap)
   meta: schema → semantic (region, ids) → disk check
   → sha == meta → header == meta → fsync(file) → rename → fsync(dir) → write meta.json → DB insert (commit) → 202
StubPipeline: received ─CAS+attempts─► analyzing ─(cut clip.wav, result)─► delivering  [result + event: ONE txn]
Device: GET /events (lease) ──► ack ──► CAS delivering → inserted | inboxed | insert_failed
```

## Key rules

- **Persist-before-ack**: the order above, ruling A2 (dir fsync). Any failure → tmp removed, no row, 500 `INTERNAL` (r=true) or the specific code. Retry after a crash between rename and commit: the final file exists with no row → it is replaced (a row-less file is never a conflict), test plan C03.
- **Cursor** (ruling A4): covers every event type. On each ack, `cursor = (first unacked insert seq − 1)` if any, else the max seq. Inserter gets `seq > max(after, cursor)` but `after` is ignored for any unacked insert ≤ after (E08: never skipped). Non-insert events are passed over.
- **Lease** (sticky, cross-feature ruling): the holder keeps it until silent > 60 s; any other inserter poll is an observer and gets 409 on ack.
- **Offline/stale**: `created_offline` = no inserter poll within 60 s before the append (last poll time persisted, survives restarts). `stale` computed at delivery; redelivered events are never stale.
- **Ack** (A5): first ack wins; same status again → 200; different → 409 `ACK_CONFLICT`. Ack of an old event whose capture has moved on records the ack and leaves the state alone. `failed` → `insert_failed`, system red `INSERT_FAILED` (or `WARP_FAILED`), `needs_review` true, `last_error`, alert hook.
- **Redeliver** (A7): from `inboxed`, `insert_failed`, `inserted`; if an unacked insert for the capture exists, return its seq (same event). `inserted` needs `force:true` (D3).
- **needs_review** (A6): every non-green capture until reviewed; dismiss doesn't clear it.

## Decisions (beyond spec/rulings)

Final list, with numbers as built: bench.md §4.

- D1 Error statuses not in §3.1: 500 `INTERNAL` (r=true) for storage failures and bugs; 421 `MISDIRECTED` (Host, A9); 409 `ACK_CONFLICT` (A5); 400 `BAD_REQUEST`.
- D2 Lists sort oldest first (`created_at`), limit default 50, max 500.
- D3 Redeliver from `inserted` requires `force:true` (the user deleted the track). Other states accept either.
- D4 Observer polls with `after` 0 start "from now" (no history of `review.changed`).
- D5 Meta whose only schema error is `audio.format` → 415 (docs/contract.md), not 400.
- D6 Allowed Origins: the extension id only. The `/label` page (F17) is same-origin; F17 adds its origin if it needs POST.
- D7 Stub alert: logs WARNING and returns `False` (= not delivered); the caller records an `ALERT_FAILED` row in `/status.last_errors`, so the 4th channel's absence is visible (test plan R1-5). `/health`, `/ready` carry `"pipeline":"stub"`; `/status` adds `warnings:["STUB_PIPELINE"]` (A10).

## Tests (`service/tests/unit/api/**`, `service/tests/integration/events/**`)

- unit/api: ingest happy path + every error code; FI on fsync/rename/commit and call-order trace; concurrency (same id ×5, different sha ×2); read endpoints, Range; redeliver/dismiss; origin/host; status/ready/health schema; stub result + S04; CAS table (all 64 edges); router auto-include; config errors.
- integration/events: long-poll wake < 100 ms (20 trials), T16, out-of-order acks, review.changed, lease 409 + expiry, offline/stale boundaries with injected clock, crash-redelivery, retention; real uvicorn subprocess: kill -9 mid-upload (no row, tmp swept), kill after commit (retry → duplicate), restart redelivery.

## Bench

Real uvicorn on an ephemeral port in a tmp HOME: 180 s 48 kHz stereo s24 upload (size, wall, RSS); kill -9 at fault points (env `CRATE_FAULT`); 200-capture ordering; long-poll wake latency; scripted fake device transcript (lease, stale → inboxed → redeliver → inserted); `/status` before/after.

## Review R1 additions

- `BUFFER_UNREADABLE` (red, system): the leader registers it in F5's REASONS and in docs/confidence.md. F6 emits it in `last_error` and `last_errors`, and in the result once the row exists.
- Migration 002 adds `captures.ingest_reasons` and `errors.count`/`first_at`. Config adds `stuck_after_s` (60). `/ready` adds a `queue` check and `warnings`. `/health` adds `library_root`.
