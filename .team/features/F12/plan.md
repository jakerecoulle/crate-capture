# F12 plan: analysis pipeline + `/analyze`

Branch `team/f12-pipeline`. Binding: wave3-rulings F12 A1-A15. When unsure: the R1-safe reading (logged below).

## Files

| File | What |
|---|---|
| `worker/__init__.py` | exports `AnalysisPipeline` |
| `worker/protocol.py` | JSON-over-`Connection.send_bytes` messages, `MAX_MSG` 32 MB, `ChildError` kinds |
| `worker/child.py` | child main: nice 10, `OMP/MKL=2`, ppid watchdog (0.5 s), stdout -> stderr (fd 1 too), loads models once via a `module:attr` factory, runs `capture` and `analyze` jobs |
| `worker/proc.py` | `ChildProcess`: spawn (multiprocessing `spawn`), boot handshake, `run(job, timeout)`, kill, recycle |
| `worker/fakes.py` | `clicks` factory: click-detecting fake models (CI, bench plumbing, F19). Args: key, crash, sleep, print, boot_error, count_file |
| `pipeline.py` | `AnalysisPipeline` (Pipeline protocol + `analyze()`): queue, attempts, parent scoring (A1), commit, finalisation |
| `api/analyze.py` | `POST /v1/analyze` (auto-included router) |
| `app.py` | default pipeline = `AnalysisPipeline()` (2 lines) |
| `pipeline_stub.py` | deleted; F6 tests keep it as `tests/unit/api/stub_pipeline.py` (test helper, explicit) |
| `scoring/rules.py`, `docs/confidence.md` | register `UNSUPPORTED_AUDIO`; widen texts of `ANALYZER_UNAVAILABLE`, `META_INCOMPLETE`, `CLIP_TOO_SHORT`, `REGION_HAS_GAP` (F7 m6) |

## Data flow (capture)

1. Worker thread: `/analyze` jobs first (A11, no preemption), then the oldest `received`.
2. `attempts >= 3` -> finalise red: `ANALYZER_UNAVAILABLE` if the last failure was a boot failure (A4), else `ANALYSIS_FAILED`.
3. TX `received -> analyzing, attempts+1` (committed before dispatch). `fault("analyzing")` (was `stub_analyzing`, A13).
4. Ensure child (boot failure = attempt failure `ANALYZER_UNAVAILABLE`, back-off 1/2/4/8.. s, cap 30 s; one ERROR per distinct message).
5. Child: `segment.prepare` (cuts `clip.wav`, fsynced) -> skip set or ingest `SILENT_CAPTURE` -> no models; else `metadata_for_run` -> sanitised `t_meta`/`k_meta` -> `extract_signals(segment, clip_offset_s=plan.clip_offset_s, health=plan.health(meta))`. Replies `{signals|null, plan: reasons, caller_reasons, notes, segment, track, skip, clip_len_s}`.
6. Parent: job id must match; `check_signals`; `score()` with `system_reasons = ingest ∪ plan.caller_reasons ∪ naming reasons`; skip -> `failure_result(primary)` with primary = SILENT_CAPTURE > SILENT_INPUT > CLIP_TOO_SHORT (keeps `SILENT_INPUT`, F7 C2); `contracts.validate("result")` (G6).
7. `analysis-<n>.json` = result + `pipeline_notes` (PEAK_MISMATCH etc, A3); write failure logged, commit goes on.
8. `fault("after_result")`; TX: `analyzing -> delivering` + result columns + `append_insert`; `fault("after_event_append")`; `ctx.after_delivery(cid)` (A2, every path).
9. Child failure (crash, timeout 120 s, garbage, stale job id, invalid signals/result): kill child, TX `analyzing -> received` with `last_error`, `ANALYSIS_ATTEMPT_FAILED` in errors. Buffer unreadable / cut error -> finalise `BUFFER_UNREADABLE` at once (A9 path kept). Service stop mid-job -> `received`, no error.
10. Recycle after 50 jobs or child maxrss > 2.5 GB (A14), not an attempt.

Track name (A15): timeline entry under the run when its youtube id differs from Samplette's; Samplette fields only when ids agree; Samplette name with no confirmable id -> not used + yellow `META_INCOMPLETE`.

## `/analyze`

`POST /v1/analyze` `analyze-request/1`. Checks in the parent (header only): schema (400 `BAD_REQUEST`), absolute + no `..` + no NUL (400 `NOT_ABSOLUTE`), realpath exists and is a file (404 `FILE_NOT_FOUND`), `sf.info` WAV/AIFF/FLAC, frames > 0 (415 `UNSUPPORTED_AUDIO`), region inside the file and end > start (400 `BAD_REQUEST`, never clamped). Cache (A8, A12): key `(realpath, st_ino, size, st_mtime_ns, region, analyzer_id)`, LRU 32 + `<state>/analyze-cache/<sha>.json`. Miss -> priority job, deadline 60 s -> 504 `ANALYSIS_TIMEOUT` (child killed if it was running our job). Models down -> 503 `NOT_READY`. Child crash on the file -> 200 red `ANALYZER_UNAVAILABLE` (name `? <file stem>`; F14 re-prefixes the clip's real name), not cached. Child segment = region (or whole file) capped at 120 s around its centre; `clip_offset_s = -segment_start` so markers are file-relative (A10); `clip_len_s` = file length; timeline treated as present (m4). Never writes outside the state dir.

## Edge cases logged (R1-safe readings)

- Ingest `SILENT_CAPTURE` with non-zero samples: stays red (ingest reason always passed).
- Samplette tempo not finite / outside 20-400, key not parseable: dropped (note `META_INVALID`), never raises a level.
- `SegmentError` (meta vs audio): deterministic -> finalise red `ANALYSIS_FAILED` at once, no retries.
- `/analyze` response is `result/1` plus `request_id` (readers ignore unknown fields).

## Tests (CI, fake models, real child processes)

`tests/integration/pipeline/`: T01-T05 (time origin, property), T06-T10 (metadata/track), T11-T18 (reasons), T19-T22 (skips), T23-T28 (estimator failures, fd-1 prints), T29-T42 (crash/hang/garbage/stale/kill -9/SIGTERM/boot failure/back-off/load once), T43-T50 (exactly one state, faults), T51-T59 (copies agree, alert per path), T60-T84 (`/analyze`), X01, X04, X09. `tests/chaos/worker/`: T36/T37 kill -9 of a real `serve` with orphan check. Real-model T95/T96 are `slow`.

## Bench

`tests/integration/pipeline/bench_f12.py giantsteps <data> N`: mp3 -> 48 kHz s24 stereo buffer, region = middle 60 s, real child via `crate-capture serve`-equivalent app; per capture latency (upload -> event), child peak RSS, level distribution, wrong-green vs GiantSteps labels. Results in `bench.md`.
