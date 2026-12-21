# F6 assurance: service core, event log, stub pipeline

Date 2026-12-21. Branch `team/f6-service-core` at `9023f9c`. Current main (`08590be`, F0-F5) is already an ancestor of the branch, so the branch tip is the merge; nothing was merged or touched on main.

## Verdict: SHIP WITH FOLLOW-UPS

No blocker, no major. Four minors (below). Every requested case passed against a real `crate-capture serve` subprocess on an ephemeral port with a temp HOME/state/library.

## Method

- Real service: `service/.venv/bin/crate-capture serve`, env `CRATE_CAPTURE_HOME/LIBRARY/LOG_DIR/PORT` on temp dirs.
- Extension side: F3's real code, imported from `extension/lib` by Node 24 (`encodeWav`, `sha256Hex`, `buildCaptureMeta`, `uuidv7`, `classifyResponse`). The POST is the same `FormData` (`meta` JSON + `audio` Blob `buffer.wav`) as `background.ts upload()`. Responses go through F3's own `classifyResponse` (202/200 -> done, 409/422 -> dead).
- Device side: F8's `client.mjs` (read from `team/f8-device-brain`, F8 is not on main) for `poll`/`ack`, 2 instances (A, B).
- Schemas: every JSON response and event logged and validated with `crate_capture.contracts` (event.v1, status.v1, capture.v1, result.v1 incl. the on-disk `analysis-N.json`, error.v1): 68 bodies, 0 violations except one (concern m3). Ingest 202/200 bodies, ack bodies, /health and /ready 200 have no schema.
- Scripts: `.team/features/F6/e2e/` (`part1..4.mjs`, `lib.mjs`, `validate.py`; scratch paths are hard-coded).

## Existing suites

| Suite | Result |
|---|---|
| `pytest -m "not slow and not mac"` (service, incl. contract, F6 unit/api, integration/events, chaos) | 1008 passed, 22 deselected, 0 failed |
| `ruff check` | clean |
| `node --test device/test/lom/*.test.mjs` | 86 / 86 |
| extension vitest | not run: no `node_modules` (not installing); F3 code was exercised directly instead |
| Test-plan IDs (F6-xxx) are not referenced in the test code, so a case-by-case mapping of the 133 plan IDs to unit tests was not done | gap, see m4 |

## Results (one row per case; evidence = scripts' output)

### Ingest with F3's request, 2 devices, sticky lease, ack (part1)

| # | Case | Result | Evidence |
|---|---|---|---|
| P1 | POST 3 s stereo 48k capture as the extension sends it | pass | 202 `received`; classifyResponse `done` |
| P2 | stored `buffer.wav` byte-identical to upload | pass | file compare |
| D1 | A parks as inserter, B polls inserter | pass | B gets `observer` (sticky) |
| E1-E3 | A's parked poll wakes with exactly one `capture.insert`; `stale:false`, `created_offline:false`; red `ANALYZER_UNAVAILABLE` | pass | POST to event 62 ms |
| E4/E5 | clip.wav frames == out-in; bytes equal F3's `sliceWav` of the buffer | pass | byte compare |
| D2 | observer B acks -> 409 `NOT_LEASE_HOLDER`; state unchanged | pass | |
| A1-A3 | holder ack `inserted` 200; same ack again 200; state `inserted` | pass | |
| E6/E7 | next capture delivered; unacked insert redelivered on the next poll even with `after=seq` | pass | |
| DUP1-3 | duplicate POST: 200 `duplicate:true`, 1 row, 1 file, 1 event, state not reset | pass | |
| DUP4/5 | same id, different bytes: 409 `ID_CONFLICT`, F3 classifies `dead`; original untouched | pass | |
| DUP6/7 | 5 concurrent identical POSTs: one 202, four 200; one event | pass | |
| S0-S6 | silent capture (peak 0, built by F3): accepted 202; event red, reasons `SILENT_CAPTURE, ANALYZER_UNAVAILABLE, ...`; `capture_health.peak==0` stored; GET red + needs_review; ack failed -> `insert_failed`, red, needs_review | pass | |
| R1 | redeliver an inserted capture -> 202 `{seq}` | pass | |

### Host / Origin (part1)

| # | Case | Result |
|---|---|---|
| O-POST x9 | POST /captures with Origin `https://samplette.io`, `http://localhost:3000`, `null`, empty, other extension id, `<ext>/`, upper-cased id, `<ext>x`, `https://evil.example` | all 403 `FORBIDDEN_ORIGIN`, no `Access-Control-Allow-Origin`; nothing persisted |
| O-GET/POST x8 | foreign Origin on status, health, ready, events, ack, redeliver, GET capture, GET audio | all 403 `FORBIDDEN_ORIGIN` |
| O-ok | exact extension Origin | 200 |
| O-pre | preflight from evil origin | 403, no ACAO (from the allowed origin: 405, see m2) |
| O-sfs | `Sec-Fetch-Site: cross-site` on /events | 403 |
| H x16 | DNS rebinding Host: `evil.example[:port]`, `127.0.0.1.nip.io:port`, `localhost.evil.example:port`, `127.0.0.1:1`, bare `127.0.0.1`, `[::1]:port`, `0.0.0.0:port` on /status and /health; ack with rebinding Host | all 421 `MISDIRECTED`, no data in the body |
| H-ok | `Host: localhost:port` | 200 |
| state | no capture or event created by any attack | pass (3 rows / 4 events before and after) |

### Chaos (part2): SIGKILL

| # | Case | Result |
|---|---|---|
| CA0-4 | 5 rounds x 10 concurrent POSTs (8-16 s, 44.1/48 kHz), `kill -9` at a random 40-300 ms. Acked 1-5 per round (14 total), the rest connection-reset | zero acked lost; every acked `buffer.wav` sha-identical; client retries of the unacked all 202/200; queue drained; 50 rows == 50 library dirs; `.tmp` empty; exactly one `capture.insert` per capture |
| CA-drain/final | device polls and acks everything | event for all 50 captures incl. every acked-before-kill; all final (`inserted`/`inboxed`); `needs_review.red == 50` |
| CB upload_mid | kill mid-body | `.tmp` had 1 partial file at kill; after restart no row, `.tmp` swept; no 202; retry 202 |
| CB after_rename | kill between rename and commit | no row, no 202; retry 202 (orphan file did not block it); no orphan dir |
| CB after_commit | kill after commit, before 202 | row exists; retry 200 duplicate; one event |
| CB stub_analyzing | kill while `analyzing` | restart requeues; retry 200; one event; ends `delivering` |
| CB after_event_append | kill right after the event append | restart does not append a second event (1 event) |

### Missing / corrupt buffer.wav (part3)

Backlog of 10 captures in `received` (the state `CRATE_FAULT=after_commit` leaves; reproduced by resetting rows in SQLite after a kill, because each fault kill only leaves one row). Then: deleted, garbage-with-short-data, truncated-in-header, zero-length buffer for four of them; service restarted.

| # | Case | Result |
|---|---|---|
| BQ2 | queue moves on | all 10 settled in 222 ms |
| BQ-x4 | each broken buffer | red, reason `BUFFER_UNREADABLE` first, event delivered, GET `red` + `needs_review` |
| BQ-good x6 | intact captures behind them | normal stub red `ANALYZER_UNAVAILABLE`, clip.wav present |
| BQ3-6 | one event per capture; `/status.needs_review.red == 10`; `last_errors` has 4 `BUFFER_UNREADABLE` with the real cause; counts stay after Inbox ack | pass |
| BQ7 | a new capture afterwards flows to the device | pass |

### /status, /ready, stub flag

| # | Case | Result |
|---|---|---|
| N1 | `needs_review.red` == every red capture across `delivering`, `inboxed`, `inserted`, `insert_failed` (3 of 3, 10 of 10, 50 of 50) | pass |
| N2-N4 | stub flagged: `/status` `pipeline:"stub"` + `warnings:[STUB_PIPELINE, ALERTS_NOT_IMPLEMENTED]`; `/ready` and `/health` also `pipeline:"stub"` | pass |
| N5 | `last_errors` has `ALERT_FAILED` per red (the alert stub does not claim success) | pass |
| N6/N7 | a yellow set via SQL is counted (`yellow:1`); `needs_review=0` decrements it. The stub cannot produce yellow and F17 (reviews) is not present, so this is a DB-level check | pass |

### Latency, size, lease (part4)

| # | Case | Result |
|---|---|---|
| LAT | 20 trials, parked poll, POST to event delivered | min 48, median 54, max 67 ms (includes upload and stub) |
| BIG | 180 s 48 kHz stereo s24 (51.8 MB) | 202 in 104 ms; peak RSS 68 MB; clip frames correct |
| LS1-3 | A holds, B observer; after `kill -9` + restart (<60 s) B still observer, A still inserter | pass |
| LS4-7 | 30 s silence: B still observer; >60 s silence: B takes it; A back as observer; `/status.inserter` = B | pass |

## Concerns

**m1 (Minor) BUFFER_UNREADABLE event carries a dead `clip_path`.** For a missing or corrupt buffer the red event's `payload.clip_path` is the broken `buffer.wav` itself (missing file in the deleted case). Evidence: part3 output. A device that inserts it will fail in Live and ack `failed`, replacing the real cause in the user's eyes with `INSERT_FAILED`. Owner: F8 (do not insert when `BUFFER_UNREADABLE` is first; ack `inboxed`) or F6 (omit/flag the path). Does not lose data: the capture is red and counted.

**m2 (Minor) Alerts are a stub.** No user-visible notification for a red capture; only `ALERT_FAILED` in `last_errors`, `ALERTS_NOT_IMPLEMENTED` in `/status` and `/ready`, and a WARNING log. Honest, as designed. Owner: F13. Related: `OPTIONS` from the allowed extension origin returns 405 (works for `fetch` with host_permissions; document it).

**m3 (Minor) Malformed HTTP is not `error.v1`.** A request with no `Host` header gets h11's plain-text 400, not an `error.v1` body (still rejected, no data). Owner: F6, cosmetic.

**m4 (Minor) Coverage gaps, stated.** Not run: extension vitest (no `node_modules`); 22 slow/mac pytest cases; F7 `cut` (F7 not on main, the stub's clip equals F3's `sliceWav` byte for byte); F8 is not on main, so only its `client.mjs` was used, not its brain or FakeLom. The 133 plan IDs are not referenced in test names, so per-case traceability to the 1008 unit tests was not audited. Owner: quality / leader (rerun with F7 and F8 merged at release).

Informational: with no inserter polling, the first event is `created_offline:true, stale:true`, so the device inboxes it (plan E13 behavior); the red is still counted.
