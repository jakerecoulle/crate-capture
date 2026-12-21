# F6 test plan: service core + event log + stub pipeline

Written from the spec (§3.1 HTTP API, §3.3 event log and long-poll, §3.4 state machine, §6 F6, Amendments B1, Wave 1 clarifications, charter 2026-12-20/21 entries on error codes, SILENT_CAPTURE, persist-before-ack) before F6 code. Author: assurance. Date 2026-12-21.
F6 is the persistence and delivery spine: R9 (no data loss), R2 (whole buffer on disk), R4 (events), and the R1 carrier (it is the first thing that can lose or hide a red/yellow).

Legend. Auto: **T** = pytest + FastAPI TestClient, tmp HOME; **I** = integration with a real uvicorn subprocess on an ephemeral port (kill -9 possible); **FI** = fault injection (monkeypatch fsync/rename/commit); **H** = hypothesis; **S** = scripted by assurance; **X** = cross-feature check at integration time; **M** = manual on the Mac.
Priority: **P0** = R1 / data loss / duplicate insert, **P1** = correctness, **P2** = polish.
Error codes are UPPER_SNAKE everywhere (charter 2026-12-20, 2026-12-21). §3.1's lowercase names are superseded: `INVALID_META`, `ID_CONFLICT`, `TOO_LARGE`, `UNSUPPORTED_AUDIO`, `AUDIO_MISMATCH`, `NOT_READY`, `DISK_LOW`, `NOT_FOUND`, `BAD_STATE`, `NOT_LEASE_HOLDER`, `BAD_REQUEST`, `FORBIDDEN_ORIGIN`.

## R1. Paths where a wrong answer could come out green, or a failure could go silent

F6 never computes a level, but it stores, stamps and delivers one. Each row must have a case below that fails if the path exists.

| # | Path | Case |
|---|---|---|
| R1-1 | Stub result emitted with a missing or non-red level, or a level-less `result` (stub shortcut) | F6-S01, S02 |
| R1-2 | Stub marks the capture green or `inserted` without an analysis (the stub IS a non-analysis; it must be red `ANALYZER_UNAVAILABLE`, `needs_review` true) | F6-S01, S03 |
| R1-3 | `capture.level` (row) disagrees with `result.level` (blob) (followup, JSON Schema cannot check) | F6-S04 |
| R1-4 | `/status.needs_review` undercounts: stub reds not counted, count not decremented after a review, or a `delivering`/`insert_failed` red missing. Extension badge then shows no alert | F6-N01..N05 |
| R1-5 | `alerts` and `sync` are no-op stubs. A no-op that returns success is a silent failure of the 4th R1 channel: stub must log WARNING/record `ALERT_FAILED`-style evidence, never pretend to have notified | F6-S05 |
| R1-6 | Ack `failed` recorded but capture not set `insert_failed` / red `INSERT_FAILED` / alert hook not called (R1 loud failure) | F6-E20 |
| R1-7 | Stale event acked `inboxed` and then the capture is neither listed in `?state=inboxed` nor in `needs_review` (a red capture vanishes into the Inbox unseen) | F6-E14, N06 |
| R1-8 | `peak == 0` (SILENT_CAPTURE, F3-R10) stored and delivered as an ordinary capture, or analysed. F6 must at least persist it and never let the stub emit a non-red result for it | F6-S06 |
| R1-9 | Dropped `capture_health` (`dropped_quanta`, `playback_rate`, `peak`, `clamped_start`) in storage so later scoring cannot see it (data stored as parsed-and-trimmed) | F6-P12 |
| R1-10 | Cursor advanced past an un-acked `capture.insert` (event lost for ever: a red never reaches Live) | F6-E07, E08, H02 |
| R1-11 | `review.changed` mistaken for an ack-needing event: it either blocks the cursor, or it is replayed to the inserter forever, or the cursor jumps over an unacked insert behind it | F6-E09, E10 |
| R1-12 | 202 returned before fsync + DB commit (a "no data loss" lie); duplicate upload with different bytes accepted as success | F6-P05..P08, P10 |
| R1-13 | Orphan file after a crash between rename and commit makes the retry fail (409) so the capture is lost at the extension (`dead`) | F6-C03 |
| R1-14 | A state transition applied without CAS (two workers, late ack) so a final state is overwritten (I1 broken) | F6-M01..M04 |
| R1-15 | Errors in a handler swallowed into a 200 / logged at DEBUG; `/status.last_errors` empty after a failure | F6-L01, L02 |
| R1-16 | `/ready` says ok while the analyzer is only a stub (`models`/`worker` checks) so an install looks healthy while every capture is red | F6-H04 |
| R1-17 | Origin check bypassed (wrong extension id, `null` origin, case, trailing slash) so a web page can POST captures or ack events | F6-O01..O08 |
| R1-18 | Stale/offline classification wrong in the unsafe direction: an event that should reach Live is inboxed forever (or vice versa) without any visible record | F6-E11..E13 |

## Acceptance criteria mapped to cases

| AC (§6 F6) | Cases |
|---|---|
| Every endpoint and error code in §3.1 | F6-A*, P*, G*, E*, K* (coverage guard F6-A00) |
| 202 only after fsync (fault injection) | F6-P05..P08, C01..C04 |
| `kill -9` mid-upload leaves no row; tmp swept at start | F6-C01, C02 |
| T16 | F6-E06 |
| Two inserters: the older gets 409 | F6-E15, E16 |
| Long-poll wakes < 100 ms | F6-E03, E04 |
| Stale and offline flags per §3.3 | F6-E11..E13 |
| State-machine CAS table test | F6-M01..M04 |
| App auto-includes `api/*` routers | F6-A02 |
| Amendment B1 `/status.needs_review`, contract test | F6-N01..N05 |
| Followup: `capture.level == result.level` serializer test | F6-S04 |

## A. App, config, contract coverage

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-A00 | Enumerate OpenAPI routes and the error-code table of §3.1; each (route, status code) has at least one test, and each code listed above is raised by a test | Equal sets; adding a route or code without a test fails | T | P1 |
| F6-A01 | `crate-capture serve` on an empty tmp HOME creates DB (WAL), library, tmp dir; binds 127.0.0.1 only; port from config default 47823 | `ss`/socket check: not 0.0.0.0 or `::` | I | P0 |
| F6-A02 | Drop a new router module into `api/` (test fixture package) | App includes it with no edit to `app.py` | T | P2 |
| F6-A03 | Every JSON response body validates against its schema (`capture.v1`, `status.v1`, `event.v1`, `error.v1`, `result.v1`) using the F0 validators; invalid examples from `contracts/examples/invalid` rejected as request bodies where they are requests | Pass | T | P0 |
| F6-A04 | `GET /health`: `{ok, version, calibrating}`, `calibrating` true while `thresholds.calibrated=false` | Pass | T | P1 |
| F6-A05 | Unknown route 404 body is `error.v1`, not FastAPI default `{"detail":...}`; 422 from FastAPI validation mapped to `BAD_REQUEST`/`INVALID_META` in `error.v1` shape | Every non-2xx body validates as `error.v1` with UPPER_SNAKE `code` and boolean `retryable` | T | P1 |
| F6-A06 | Config: unreadable/invalid config file | Refuses to start with a clear message; never starts on defaults silently pointing at a different library path | T | P1 |
| F6-A07 | Library path inside `~/Music/library` (iCloud) | Refuse to start (charter: never writes inside iCloud). If F15 owns it, record "F15" and test that F6 exposes a `library_path` check used by `/ready` | T | P2 |
| F6-A08 | Logging: structured, no WAV bytes, no full captured titles above INFO; ERROR for rejected CAS transitions | Pass | T | P2 |
| F6-A09 | Service runs from a dev tree: spec says "Never runs from a dev tree" for the installed service; `serve` must not require `PYTHONPATH` hacks. Verify `uv run crate-capture serve` works with the frozen env | Pass | I | P2 |

## P. POST /captures (ingest, persist-before-ack)

Fixture builder: generates a valid PCM s24le WAV (sine, 2 s and 180 s variants, 44.1/48/96 kHz, mono/stereo), computes sha256 and builds `capture-meta/1`.

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-P01 | Valid upload | 202 `{capture_id, state:"received"}`; files in library under the write-once layout; DB row `received`; `GET /captures/{id}` returns `capture.v1` with no `level` key (Wave 1: absent until a result) | T | P0 |
| F6-P02 | The stored WAV is byte-identical to the upload (sha256 of file == meta sha256) | Equal | T | P0 |
| F6-P03 | Duplicate: same id, same sha | 200 `{..., duplicate:true}`; one row, one file, no second event | T | P0 |
| F6-P04 | Same id, different sha | 409 `ID_CONFLICT` (r=false); original untouched (hash unchanged) | T | P0 |
| F6-P05 | FI: `os.fsync` on the file raises | 5xx (retryable) or 507; no row; no file at the final path; tmp removed or swept | FI | P0 |
| F6-P06 | FI: `os.rename` raises | Same as P05 | FI | P0 |
| F6-P07 | FI: DB commit raises after rename | 5xx; the final file is removed OR a startup reconcile removes/adopts it (see C03); no 202 ever sent | FI | P0 |
| F6-P08 | Ordering proof: record the call order via instrumented wrappers | tmp write -> sha check -> header-vs-meta check -> fsync(file) -> rename -> fsync(dir) -> DB commit -> response. **Ambiguity** A2: spec lists fsync before rename, not directory fsync | T | P0 |
| F6-P09 | Meta fails schema (`INVALID_META`): missing `region`, `capture_id` not uuidv7, `schema:"capture-meta/2"` (vN-1 accepted, vN+1 not), unknown extra fields ignored | 400 `INVALID_META` r=false; nothing written; unknown fields accepted | T | P1 |
| F6-P10 | Semantic meta checks not in JSON Schema: `in_frame >= out_frame`, `out_frame > frames`, timeline frame negative, `buffer_filled_s` > 180 | 400 `INVALID_META` (never silently clamped; clamping hides a mark bug) | T | P0 |
| F6-P11 | `audio_mismatch` (r=true): sha wrong; header sample rate != meta; channels != meta; frame count != meta (header says N, meta M); truncated body; data chunk length lies; 16-bit WAV with meta s24 | 422 `AUDIO_MISMATCH` retryable true; nothing persisted | T | P0 |
| F6-P12 | `capture_health` and `samplette` blocks persisted verbatim (`peak`, `tab_muted`, `clamped_start`, `buffer_start_frame`, `mark_latency_ms`, `dropped_quanta`, `playback_rate`) | Re-read from DB/meta file equal to input (R1-9) | T | P0 |
| F6-P13 | Non-WAV audio (MP3, FLAC, random bytes), RF64, 32-bit float WAV | 415 `UNSUPPORTED_AUDIO` r=false. **Ambiguity** A3: 32-bit float WAV allowed? Spec says PCM s24le only | T | P1 |
| F6-P14 | Size: body 256 MB + 1 | 413 `TOO_LARGE`; rejected from `Content-Length` before reading the body; chunked body without length stops at the cap; peak RSS stays < 200 MB for a 47 MB upload (streamed to tmp, not buffered) | I | P1 |
| F6-P15 | Disk low: injectable free-space probe returns 1.9 GB | 507 `DISK_LOW` r=true; nothing written. Probe 2.0 GB exact boundary accepted | FI | P1 |
| F6-P16 | `not_ready`: DB or library check failing (read-only library dir) | 503 `NOT_READY` r=true, no partial state | FI | P1 |
| F6-P17 | Multipart abuse: missing `meta` part, missing `audio`, duplicate parts, meta not JSON, meta 10 MB, wrong content-type, part names swapped | 400 with `error.v1`; no 500 | T | P1 |
| F6-P18 | Concurrency: 5 clients post the same id+bytes at once | exactly one 202 and four 200 duplicates; one row; one file | T | P0 |
| F6-P19 | Concurrency: 2 clients post same id, different bytes | one success, other 409; the stored sha equals the winner's | T | P0 |
| F6-P20 | Two different captures concurrently (large) | Both succeed, independent; DB not locked (`busy_timeout` honoured, no `database is locked` 500) | T | P1 |
| F6-P21 | Large real size: 180 s, 48 kHz, stereo s24 (about 52 MB) and 96 kHz (about 104 MB) | 202; wall time recorded; RSS recorded | S | P1 |
| F6-P22 | Region clip: if the stub cuts `clip.wav` from the buffer (stub emits `clip.wav` = region), file exists after the event, frame count == `out_frame - in_frame`, samples equal the buffer slice. **Ambiguity** A1: F7 owns `cut.py`; stub must either import it by contract or carry a minimal slicer. Assert the same bytes as F7's cut when F7 lands (X) | T/X | P0 |
| F6-P23 | Idempotent retry after partial processing: capture exists as `received`, upload again (extension retry) | 200 duplicate; pipeline not re-triggered twice | T | P1 |
| F6-P24 | Filename/path safety: `capture_id` is validated uuidv7 before it touches a path; `../` or absolute id rejected at meta validation | 400; no write outside library | T | P0 |
| F6-P25 | Library write-once: second write attempt to an existing final path (forced) never truncates it | Original file intact | T | P0 |

## G. Read endpoints, review/redeliver/dismiss, audio

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-G01 | `GET /captures/{id}` unknown | 404 `NOT_FOUND` | T | P1 |
| F6-G02 | `GET /captures?needs_review=true`, `?state=inboxed`, `&limit=50`; limit 0, 1000, `-1`, `abc`; bad state value | Correct filtering and ordering (newest first? record it); limit capped; bad values 400 `BAD_REQUEST` | T | P1 |
| F6-G03 | `GET /captures/{id}/audio/clip` and `/buffer`: full 200 `audio/wav`; `Range: bytes=0-99`, open-ended, suffix, past EOF (416), multi-range | 206 correct bytes/`Content-Range`; the bytes match library file; clip before result exists = 404 | T | P1 |
| F6-G04 | `/audio/` for other kind (`../`, `meta`, `clip_aligned`) | 404, never a file outside the capture dir | T | P0 |
| F6-G05 | `POST /captures/{id}/redeliver` on `received` | 409 `BAD_STATE` | T | P1 |
| F6-G06 | redeliver on `inboxed`, `insert_failed`, `inserted`: appends non-stale `capture.insert`, state `delivering`; `{force:true}` and `{force:false}` | 202 `{seq}`; event `stale:false`, `created_offline:false` regardless of lease state (user asked) | T | P0 |
| F6-G07 | redeliver idempotent: undelivered insert already pending -> same `seq`, no second event | Equal seq; one event row | T | P0 |
| F6-G08 | redeliver twice quickly while first delivered but unacked | Defined: returns the pending seq. **Ambiguity** A7: "pending" = unacked, including delivered-but-not-acked | T | P1 |
| F6-G09 | dismiss: `inboxed` -> `dismissed`; from other states 409 `BAD_STATE`; unknown 404; dismissing removes it from `needs_review` count? | Per spec + record. A dismissed red still counted in `/status.needs_review`? **Ambiguity** A6; assurance expects: not counted once reviewed, but dismiss is not a review; decide | T | P0 |
| F6-G10 | `POST /reviews`, `GET /label*` belong to F17: F6 returns 404 `NOT_FOUND` (or not mounted) and must not claim them | 404 | T | P2 |

## E. Event log, long-poll, lease, ack

Fixtures: `fake_device(instance, role)` helper issuing polls and acks; injectable clock; waiter timing via monotonic clock.

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-E01 | Upload -> stub pipeline -> exactly one `capture.insert` appended, in the same transaction as the result; payload validates `event.v1` and `result.v1` | One event; seq increments | T | P0 |
| F6-E02 | Poll with events present returns at once, up to 20, ordered by seq; 25 pending -> 20 then 5 | Pass | T | P1 |
| F6-E03 | Poll with none: blocks until `timeout` then `{events:[], lease, cursor}`; `timeout` 0, 1, 25, 26, 300, negative, non-numeric | Clamped or 400; never hangs the worker; default 25 | T | P1 |
| F6-E04 | Waiter wake: poll parked, append event | Response within 100 ms (measured 20 trials, max reported); 10 parked waiters all return correct events, no missed wakeup under a race (append just before the waiter parks) | T | P0 |
| F6-E05 | Missed-wakeup race: append between "check empty" and "park" (inject delay) | Event still delivered within one poll interval, not after full timeout | FI | P0 |
| F6-E06 | **T16**: fresh device `after=0` after all acked | `[]`, no history replay | T | P0 |
| F6-E07 | Cursor: ack seqs out of order (ack 3 before 2) | Cursor stays below 2 until 2 acked; then jumps to 3 (spec: every earlier insert acked) | T | P0 |
| F6-E08 | Unacked insert behind an acked later one: next poll still returns the unacked seq (not skipped by `after` hint) | Delivered again | T | P0 |
| F6-E09 | `review.changed` interleaved: seq 4 insert, seq 5 review.changed, ack 4 | Cursor semantics defined: review.changed never blocks and never replays endlessly to the inserter. **Ambiguity** A4: spec says cursor advances over ack'd inserts only; a `review.changed` after the cursor would be returned on every inserter poll. Assurance expects per-role delivery state | T | P0 |
| F6-E10 | Observer poll: receives only `review.changed`; never `capture.insert`; ack on a `review.changed` seq -> 200/404 defined | Pass | T | P0 |
| F6-E11 | `created_offline`: no inserter poll in the 60 s before append -> true; poll 59 s before -> false; boundary 60 s | Boundary pinned with injected clock | T | P0 |
| F6-E12 | `stale` at delivery: `created_offline` true -> stale; age 7199 s false, 7201 s true; `stale_after_s` config honoured; clock moving across the delivery | Pass | T | P0 |
| F6-E13 | First start of a new service (no inserter ever): upload -> event is `created_offline:true` -> delivered stale -> device acks `inboxed`. Documented behaviour; capture lands in Inbox, with an R1 alert still raised (red) | Pass; R1-7 | T | P0 |
| F6-E14 | Ack `inboxed`: state `inboxed`; capture appears in `?state=inboxed`; `needs_review` stays counted if yellow/red | Pass | T | P0 |
| F6-E15 | Lease: A polls inserter, then B polls inserter | B becomes holder; A's next poll returns `lease:"observer"`; A's ack -> 409 `NOT_LEASE_HOLDER`; B acks OK | T | P0 |
| F6-E16 | Lease expiry: holder silent 61 s (injected clock) | Observer polling as inserter gets the lease; holder at 59 s keeps it | T | P1 |
| F6-E17 | Lease flapping (A,B alternate every poll) for 50 rounds: exactly-once insert per event is **not** guaranteed across two sets (different Live sets); service must not lose events or double-append. Count: every event acked exactly once or redelivered | No event lost; no seq reused | T | P1 |
| F6-E18 | Ack idempotent: same (seq,status) twice -> 200 and no state change; same seq different status (inserted then failed) | 200 for same; different status 409 `BAD_STATE`? **Ambiguity** A5 (spec: only "same again -> 200") | T | P1 |
| F6-E19 | Ack validation: bad `instance` uuid, status not in enum, `failed` without `error` (schema `if/then`), unknown seq 404, ack for `review.changed` | 400 `BAD_REQUEST` / 404 as spec | T | P1 |
| F6-E20 | Ack `failed` -> state `insert_failed`; capture red `INSERT_FAILED` (system reason set by service from the ack), `needs_review` true; alert hook called once with the capture id and code; `GET` shows `last_error` | R1-6 | T | P0 |
| F6-E21 | Ack `failed` with `error.code:"WARP_FAILED"` -> red `WARP_FAILED`; `PREVIOUS_INSERT_FAILED` code accepted and recorded | Pass | T | P1 |
| F6-E22 | Ack `inserted`/`duplicate` -> `inserted`; `readback` stored (opaque), size-capped | Pass; 1 MB readback rejected 400/413 | T | P1 |
| F6-E23 | Crash ordering (§3.3): insert delivered, no ack, device polls again | Redelivery of the same seq; ack `duplicate` -> `inserted`; one capture row | T | P0 |
| F6-E24 | Service crash after append before the response (kill between commit and send) | Next poll returns the event | I | P0 |
| F6-E25 | Event retention: events older than 30 days purged, un-acked insert events never purged | Pass | T | P2 |
| F6-E26 | `after` hint higher than max seq / negative / garbage: ignored or clamped; never causes a skip of unacked events | Pass | T | P0 |
| F6-E27 | Poll client disconnects mid-wait: waiter removed (no leak after 1000 aborted polls) | Pass | T | P1 |
| F6-E28 | `role` missing/invalid; `instance` not a uuid | 400 `BAD_REQUEST` | T | P1 |
| F6-E29 | Delivery of the same event to the holder twice without an ack in between (re-poll after a response lost) | Returned again, same seq, same payload bytes | T | P0 |

## M. State machine (CAS)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-M01 | Table test: every allowed edge in §3.4 (including `received -> analysis_failed`, `inserted -> delivering` via redeliver) | Allowed edge succeeds, `updated_at` bumps | T | P0 |
| F6-M02 | Table test: every forbidden edge (all 8x8 minus allowed) | 0 rows updated, ERROR log line, caller gets a typed error, state unchanged | T | P0 |
| F6-M03 | CAS race: two threads apply `delivering -> inserted` and `delivering -> inboxed` | Exactly one wins; final state consistent with the winner's ack record | T | P0 |
| F6-M04 | Static check: grep service source for `UPDATE captures SET state` outside `store/`; there must be one writer function using `WHERE state=:from` | One site | S | P0 |
| F6-M05 | Stub pipeline `received -> analyzing -> delivering` with `attempts` committed first. `analysis_failed` path reachable by test seam (attempts==3) and yields a red `ANALYSIS_FAILED` result + event in one txn (F12 reuses) | Pass | T | P1 |
| F6-M06 | Restart recovery: rows left in `analyzing` after a crash return to `received` (attempts unchanged); `delivering` rows with no pending event get one | No capture stuck in a non-final state after restart (I1) | I | P0 |

## N. /status and /ready (B1, R1 badge)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-N01 | `/status` validates `status.v1`; counts per state correct after a scripted sequence | Pass | T | P0 |
| F6-N02 | `needs_review {red, yellow}`: 3 red, 2 yellow, 4 green -> `{3,2}` | Pass | T | P0 |
| F6-N03 | After a review (F17 not present) simulate `needs_review=false` row update -> count decrements | Pass | T | P0 |
| F6-N04 | A capture whose result is red but state `inboxed`, `delivering`, `insert_failed`, `analysis_failed`: all counted | Pass (R1-4) | T | P0 |
| F6-N05 | Capture received with no result yet (`received`/`analyzing`): not counted as green; `oldest_non_final_age_s` non-null | Pass | T | P1 |
| F6-N06 | `inserter {instance, last_seen_s}` null when none; `unacked_events`; `sync_backlog` (stub 0); `last_errors` max 10 newest first, each has `at`; `audit {n, wrong_green}` | Pass | T | P1 |
| F6-N07 | `last_errors` records: rejected CAS, ack failed, ingest 5xx, alert stub invoked. Codes UPPER_SNAKE (incl. `ALERT_FAILED`) | Pass | T | P0 |
| F6-N08 | `/ready`: all checks ok -> 200 `{ok:true, checks}`; each of db/library/disk/models/worker failing individually -> 503 naming it | Pass | FI | P1 |
| F6-N09 | `/status` cost: 10 000 captures in DB, response < 200 ms (indexes) | Pass | S | P2 |

## S. Stub pipeline, alerts and sync stubs

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-S01 | Every stub result: `result.level == "red"`, `system.level == "red"`, reason `ANALYZER_UNAVAILABLE`, clip name `?? BPM · ?? key !`, color red (0xFF3636), `warp.mode == "none"` and no markers, `bpm.value`/`key.value` null, `calibrating` true, `audit` false | Pass; validates `result.v1` | T | P0 |
| F6-S02 | Contract test: no code path writes a result without `level` for bpm, key, downbeat, system and the clip (monkeypatch the serializer to drop it; the write must fail) | Raises; no row | T | P0 |
| F6-S03 | `needs_review` true on every stub capture; `audit` false | Pass | T | P0 |
| F6-S04 | Serializer: `capture.level == result.level` for every state that has a result; row-level column and blob compared after each transition | Pass | T/H | P0 |
| F6-S05 | `alerts.notify(...)` stub: logs WARNING "alert channel not implemented", records an entry the test can read; does NOT report success to the capture. F13 replaces it; the test is the contract F13 must keep | Pass. **If it silently returns, raise a Major** | T | P0 |
| F6-S06 | `capture_health.peak == 0` upload: persisted; result red; reason includes `SILENT_CAPTURE` (R1-8; F6 or F7 sets it, **Ambiguity** A8) and the stub never labels it merely `ANALYZER_UNAVAILABLE` alone | Pass | T | P0 |
| F6-S07 | Stub does not read the audio beyond the cut; no network access (socket monkeypatch raises) | Pass | T | P2 |
| F6-S08 | Stub failure injection (cut raises): capture reaches a final state with a red result, not stuck in `analyzing` | Pass | FI | P0 |
| F6-S09 | `sync.py` stub: `sync_backlog` 0 and nothing written outside the library | Pass | T | P2 |
| F6-S10 | F12 handoff: stub removal is a single module delete and a registry swap; `pipeline_stub` imported only through an interface (`Pipeline` protocol) | Static check | S | P2 |

## O. Origin and network surface (R1-17)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-O01 | No `Origin` (device Node, curl) | Allowed | T | P1 |
| F6-O02 | `Origin: chrome-extension://kgbhjcpfldnmldjocipmbjbfhdpebhef` | Allowed | T | P0 |
| F6-O03 | Other extension id; `https://samplette.io`; `http://localhost:3000`; `null`; empty string | 403 `FORBIDDEN_ORIGIN` on **every** route (POST /captures, ack, events, reviews, GET status) | T | P0 |
| F6-O04 | Case/trailing-slash/prefix variants: `chrome-extension://kgbhjcpfldnmldjocipmbjbfhdpebhef/`, uppercase id, id plus suffix `...xyz` | 403 (exact match only) | T | P0 |
| F6-O05 | Preflight `OPTIONS` from the allowed origin: either handled with correct headers, or documented as unnecessary (host_permissions). Preflight from a bad origin 403 | Pass | T | P1 |
| F6-O06 | `Host` header not `127.0.0.1:port`/`localhost:port` (DNS rebinding) | Rejected. **Ambiguity** A9: not in the spec; assurance recommends it | T | P1 |
| F6-O07 | Extension id comes from config/constant and matches the one pinned in the extension manifest key (cross-check at integration) | Equal | X | P0 |
| F6-O08 | Error responses carry no permissive CORS headers to a bad origin | Pass | T | P1 |

## L. Logging and loudness (R1-15)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-L01 | Force an unhandled exception in a route | 500 body is `error.v1` (`INTERNAL`, retryable true); logged at ERROR with traceback; appears in `/status.last_errors` | T | P0 |
| F6-L02 | Background task exception (stub pipeline) | Same: ERROR, `last_errors`, capture not left in `analyzing` | FI | P0 |
| F6-L03 | Log rotation/size: 1000 uploads do not grow the log unbounded (rotating handler configured) | Pass | S | P2 |

## C. Chaos (R9)

Run against a real subprocess (I) with a harness that can `kill -9` at named points (env var `CRATE_FAULT=point`) so the kill is deterministic.

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F6-C01 | `kill -9` mid-upload (after 50% of body) | Restart: no DB row for the id; tmp dir swept at start (count logged); re-upload succeeds | I | P0 |
| F6-C02 | Tmp sweep does not delete a tmp file belonging to an in-flight upload of a second live process / just-started upload (age threshold or lock) | Only stale tmp files removed | I | P1 |
| F6-C03 | Kill between rename and DB commit | Restart reconcile: file with no row is quarantined or adopted; re-upload of the same id succeeds with 202 (not 409 / not stuck); no orphan WAV without a row accumulates silently (reported in `doctor`/log) | I | P0 |
| F6-C04 | Kill after DB commit before the 202 response | Client retry gets 200 duplicate; capture proceeds exactly once | I | P0 |
| F6-C05 | Kill during pipeline (`analyzing`) | Restart returns it to `received` and the stub completes it; exactly one event | I | P0 |
| F6-C06 | Kill between result write and event append — must not be possible (same txn). Fault-inject a rollback between them | Neither result nor event persisted, state unchanged, retried | FI | P0 |
| F6-C07 | Kill while 3 long-polls parked and 2 events un-acked; restart; devices reconnect | Un-acked events redelivered; cursor intact; lease honoured per saved `lease_seen_at` | I | P0 |
| F6-C08 | SIGTERM during upload and during poll | Graceful: in-flight upload either completes (202) or no row; polls return | I | P1 |
| F6-C09 | SQLite file locked / DB removed under the running service | `/ready` 503; uploads 503 `NOT_READY`; no 202 | FI | P0 |
| F6-C10 | Disk fills mid-upload (tmpfs of 10 MB) | 507 or 5xx; tmp removed; service stays up; next upload works after space freed | FI | P1 |
| F6-C11 | System clock jumps back 1 h then forward 3 h | Lease, stale and `created_offline` use monotonic where possible; no negative ages; no mass stale | FI | P1 |
| F6-C12 | 200 sequential captures of 5 s clips and 20 concurrent polls for 2 minutes | No errors, all in exactly one final state after devices ack, RSS flat (+/- 50 MB) | I | P1 |
| F6-C13 | Invariant I1 check helper `assert_i1(db)`: every capture in one final state or all non-final within bounds; used by the above and handed to F19 | Helper exists | T | P0 |

## H. Property tests

| ID | Property | Auto |
|---|---|---|
| F6-H01 | Random interleaving of {upload, poll, ack(ok/failed/inboxed/duplicate), redeliver, dismiss, restart} never yields: two final states, a capture with no event after `received`+pipeline, a cursor above an unacked insert, a duplicate `capture.insert` pending for one capture | H |
| F6-H02 | Cursor monotonic non-decreasing; equals max seq such that all earlier inserts acked | H |
| F6-H03 | Event seq strictly increasing, no gaps reused after purge | H |
| F6-H04 | `/ready` true implies pipeline is the real one or an explicit `stub:true` field is present in `/ready` and `/health` (R1-16). **Ambiguity** A10: spec has no such field; assurance requires the stub to be visible somewhere | T |

## Integration (neighbors)

| ID | Case | Neighbors | Auto |
|---|---|---|---|
| F6-X01 | F3/F9 `fake_extension` uploads a real WAV built by the extension's `wav.ts` encoder (checked-in fixture) | F3: header byte-exact s24, sha matches | X |
| F6-X02 | F8 device against live F6: fake LOM; poll, insert, ack; capture ends `inserted`; second run after restart `duplicate` | F8, F2 | X |
| F6-X03 | F9 badge mocked `/status` replaced by the real one: schema valid; red/yellow counts drive the 4 badge states | F9 | X |
| F6-X04 | F7 segmentation + cut called by the stub if F7 has landed; exact clip frames | F7 | X |
| F6-X05 | Contract examples: every `contracts/examples/valid` file for request types is accepted; every `invalid` rejected with `error.v1` | F0 | T |
| F6-X06 | F13/F16 replacing the stubs does not change F6's tests (the stub tests become interface tests) | F13, F16 | X |

## What the author's bench must show (`.team/features/F6/bench.md`)

1. Commands and outputs of the unit/integration suites, with counts (pass/skip) and the `-m` marks used.
2. A real uvicorn run: `curl` upload of a 180 s 48 kHz stereo s24 WAV (size, wall time, peak RSS); `kill -9` at each fault point in C01, C03, C04, C05 with the restart log lines and final `/status`.
3. Latency numbers: long-poll wake max over 20 trials (< 100 ms), upload to event time with the stub.
4. The fsync/rename/commit order trace (P08), and proof that FI cases leave no row and no final file.
5. A scripted fake device doing poll, ack, a second inserter taking the lease (409), stale -> inboxed -> redeliver -> `inserted`, in one transcript.
6. `/status` and `/ready` JSON before and after, with a red stub capture raising `needs_review.red`.
7. Evidence for R1-5: the stub alert logs, and an explicit statement of what the stubs do not do.
8. The decisions taken on A1..A10 below.

## Ambiguities and spec gaps for the leader

- **A1.** Who cuts `clip.wav` in the stub: F7 owns `audio/cut.py` and F6 must not depend on unmerged code. Either F6 carries a minimal slicer (then X04 compares it to F7's) or the stub emits the whole buffer region copy by `wave`/`soundfile`.
- **A2.** Directory fsync after rename is not in the spec; without it the 202 can precede a durable directory entry on power loss. Recommend including it.
- **A3.** Accepted WAV subformats (PCM s24 only? s16 for tests? WAVE_FORMAT_EXTENSIBLE).
- **A4.** `review.changed` and the inserter cursor (E09): the spec's cursor only tracks inserts.
- **A5.** Ack with a different status for the same seq.
- **A6.** Does a dismissed or inboxed red count in `needs_review`? The badge must not go silent on an unreviewed red because it was dismissed. Recommend: dismiss clears the count only for the Inbox flow, never for `insert_failed`.
- **A7.** "Pending undelivered insert" for redeliver idempotence.
- **A8.** Who sets `SILENT_CAPTURE` from `capture_health.peak == 0`: F6 at ingest (a red result with no analysis) or F7. F6 must not leave it to a stage that can be skipped.
- **A9.** Host-header check against DNS rebinding is not in the spec.
- **A10.** No `stub` flag in `/health` or `/ready`; with the stub in place `/ready` can say `ok:true` while every capture is red `ANALYZER_UNAVAILABLE`.
- **A11.** Followup: error code case. Tests above assume UPPER_SNAKE across `error_body.code`, `ack.error.code`, `/status.last_errors`; the table in §3.1 still shows lowercase. `error.v1` pattern already enforces UPPER_SNAKE, so the lowercase table cannot be returned at all.

## Counts

About 185 cases: 25 ingest, 29 events, 6 state machine, 9 status/ready, 10 stub, 8 origin, 3 logging, 13 chaos, 4 properties, 6 integration, 9 app, 10 read/review, plus the R1 table of 18 paths (each mapped).
