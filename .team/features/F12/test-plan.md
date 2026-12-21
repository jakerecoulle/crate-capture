# F12 test plan: analysis pipeline + `/analyze`

Written from the spec (§3.1 `/analyze`, §3.3, §3.4, §4.1-4.7, §6 F12, the Amendments m4/m5, Wave 1 and wave 2 rulings, followups) and the merged interfaces (`audio/segment.prepare`, `estimators/signals.extract_signals`, `scoring.score/failure_result`, `events.append_insert`, `pipeline_stub`). Written before F12 code. Author: assurance. Date 2026-12-21.

F12 is where every R1 rule meets real audio. F5 decides levels; F12 decides **which inputs F5 sees**. A dropped reason, a wrong time offset or a lost failure here gives a valid-looking green (or a silent no-insert) with every earlier test still passing. So most P0 cases below are about wiring, not maths.

## Legend

- **Kind**: `unit` (pure, fake models), `integ` (real SQLite + app via TestClient or a real uvicorn subprocess, fake or real models), `e2e` (several features together: F6 + F7 + F4 + F5 + F8 fake).
- **Where**: `CI` runs on every PR (ubuntu, `-m "not slow and not mac"`, **fake models only**: the S-KEY weights are non-commercial and CI must never load them, `CRATE_CI=1`). `local` = needs real models (`slow`) or macOS / Live / human ears. A slow test must be **deselected by marker, never skipped**: `PYTEST_MAX_SKIPS=0` makes a skip fail CI (the F4 incident, charter 2026-12-21).
- **Pri**: P0 = R1 wrong-green, silent failure, data loss, duplicate or lost event. P1 = correctness. P2 = polish.
- **Fakes**: `FakeModels` (`estimators.signals.Models`) that return scripted beats / keys, can raise, can sleep, can print to stdout and fd 1. A **click-track builder** makes buffers with known beat times (1 ms accurate), several songs, silences and a Samplette timeline. Synthetic clicks prove the plumbing, not music accuracy (that is F11).
- **Child under test**: the spec says "spawned child". Whatever the transport, tests drive it through the public `Pipeline` protocol (`start/stop/kick/checks`) and `POST /v1/analyze`, so they do not depend on the IPC format.

## R1: where a wrong green or a silent failure can come out of F12

Each risk lists its cases. These come first and gate the verdict.

| # | Risk | Cases |
|---|---|---|
| R1-1 | **Time-origin error.** Signals are computed on the *segment*; `warp.markers` and `downbeat.anchor_s` must be relative to `clip.wav`. If `clip_offset_s` is not passed (or passed twice), markers sit a fixed distance off the beat while the level stays green and F2's readback passes (it only checks that Live got what was planned) | T01-T05 |
| R1-2 | **Metadata from the wrong song** (Samplette page shows song B, region is in song A) lifts or sets the fused value. `metadata_for_run` returns `(None, None, note)` when ids differ; F12 must call it and pass the result, not `meta["samplette"]["tempo"]` | T06-T09 |
| R1-3 | **A reason is dropped between F7 and F5.** `plan.caller_reasons()`, `ingest_reasons` (SILENT_CAPTURE), `health` (dropped quanta, playback rate, region_spans_tracks, timeline_present) all have to reach `ScoreContext`/signals. Any one lost = a green that should have been yellow/red | T10-T18 |
| R1-4 | **Skip-analysis cases analysed anyway** (SILENT_CAPTURE, SILENT_INPUT, CLIP_TOO_SHORT): models run on silence and invent a tempo | T19-T22 |
| R1-5 | **A failed estimator is swallowed into a green** (one model raises, times out, returns NaN, prints junk) | T23-T28 |
| R1-6 | **Failure with no loud outcome**: child crash, hang, OOM, garbled IPC, bad result, model missing -> no insert event, or an insert with no alert, or a retry loop that never ends | T29-T42 |
| R1-7 | **Exactly-one-final-state broken**: two events for one capture (retry after the commit), or none (crash between result and event), or result without event | T43-T50 |
| R1-8 | **Level disagrees across copies**: `result.level`, `captures.level`, event `level`, `color_rgb`, the name's `?`, `needs_review`, `audit` | T51-T55 |
| R1-9 | **`/analyze` returns a level that `/captures` would not**, or a *cached* answer for different audio / region / thresholds | T60-T75 |
| R1-10 | **Alert path skipped** for results produced by the real pipeline (the stub called `after_delivery`; the replacement must too, on every finalisation path) | T56-T59 |
| R1-11 | **Orphan child** after a service crash keeps eating 2 GB at nice 10, and a second child starts next to it | T36-T37 |
| R1-12 | **Wrong track name** after a track change (Samplette's title applied to audio from another song) | T14, T15 |

## A. Time origin and warp plumbing (R1-1)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T01 | Click track 120 BPM, first click 0.412 s into the buffer. Region starts 7.0 s in; segment starts earlier (centre-60 s window). Fake beat model returns the true click times in segment coordinates | `downbeat.anchor_s` and `warp.markers[0].sample_time` equal the first click *inside clip.wav* (read clip.wav, find the click) within 2 ms | e2e CI | P0 |
| T02 | Same, region at the very start of the segment (`clip_offset_s == 0`) | markers unchanged vs T01 modulo the shift | e2e CI | P0 |
| T03 | Region in the middle of a 120 s segment (offset 41.3 s) | the last marker `sample_time` equals the end of clip.wav within 1 ms (F5 rule) and no marker is negative or past the clip | e2e CI | P0 |
| T04 | Property (hypothesis): random region offsets, random tempo 70-180, beats at known times | marker i lies on a true click within 2 ms, or the result is not green | unit CI | P0 |
| T05 | Negative-offset trap: first beat falls before the clip start (anchor < 0 in segment coords) | anchor is the first beat >= 0 of the **clip**; never a negative sample_time | unit CI | P0 |

## B. Metadata and track context (R1-2, R1-12)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T06 | Timeline: A 0-100 s, B 100-180 s. Region in A. `samplette` = B's tempo 174 / key (A is really 87 / D minor) | `t_meta`/`k_meta` are null in the signals; value from analysis; no `META_*` reason from B | e2e CI | P0 |
| T07 | Same but `samplette.youtube_id` = A's id and tempo = A's octave (174 vs 87) | value = Samplette 174, `META_OCTAVE`, yellow, never green | e2e CI | P0 |
| T08 | Metadata present but timeline empty (non-Samplette tab) | `META_TRACK_UNKNOWN`: metadata unused; `TIMELINE_MISSING` yellow; clip <= yellow | e2e CI | P0 |
| T09 | Malformed Samplette values that passed ingest: key `"Dm"`, `"D♭ minor"`, `"unknown"`, `""`; tempo 0, negative, 1e9 | no exception, no ANALYSIS_FAILED, metadata ignored or lowering only; never raises a level (T11) | unit CI | P0 |
| T10 | Capture after an F10 `left` event (null-identity boundary): `[A at 0, left at 40 s]`, region at 60 s | metadata for A not applied (`META_TRACK_UNKNOWN`); no crash; result is whatever the audio supports, track name per A15 | e2e CI | P1 |

## C. Reasons reach the result (R1-3)

One e2e test per row: build the capture, run the real pipeline with fake models that would otherwise yield a perfect green, assert the result is **not green** and carries the code in `system.reasons`.

| ID | Input | Expected level / code | Kind / Where | Pri |
|---|---|---|---|---|
| T11 | `capture_health.dropped_quanta = 3` | yellow `CAPTURE_DROPOUTS` | e2e CI | P0 |
| T12 | `playback_rate = 1.25` | red `PLAYBACK_RATE` (bpm and key) | e2e CI | P0 |
| T13 | Region crosses a timeline track change | red `REGION_SPANS_TRACKS`, insert still emitted (T9) | e2e CI | P0 |
| T14 | Region 100 ms after a track change | yellow `TRACK_BOUNDARY_NEAR` | e2e CI | P0 |
| T15 | `buffer_start_frame` missing | yellow `META_INCOMPLETE` | e2e CI | P0 |
| T16 | `clamped_start: true` | yellow `REGION_CLAMPED` | e2e CI | P0 |
| T17 | Region with a 2 s silent hole | yellow `REGION_HAS_GAP` | e2e CI | P0 |
| T18 | Every code in `segment.CODES` and `ingest_reasons()` is accepted by `ScoreContext.system_reasons` (no `ValueError: not a caller system reason`) and is listed in `docs/confidence.md`. A new F7 code that F5 rejects would turn into ANALYSIS_FAILED | passes; registry test extended | unit CI | P0 |

## D. Skip-analysis cases (R1-4)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T19 | `capture_health.peak == 0` (ingest sets `SILENT_CAPTURE`) | red result, `?? BPM · ?? key !`, models **not invoked** (FakeModels call counter = 0), insert emitted, alert | e2e CI | P0 |
| T20 | Meta peak > 0 but samples all zero (A6: samples win) | `SILENT_CAPTURE`, models not invoked | e2e CI | P0 |
| T21 | Region of 0.6 s | red `CLIP_TOO_SHORT`, models not invoked, clip.wav exists and is 0.6 s | e2e CI | P0 |
| T22 | Region 25 s, 0.5 s active (rest digital silence) | red `SILENT_INPUT` or `CLIP_TOO_SHORT`; never yellow; models not invoked or result red | e2e CI | P0 |

## E. Estimator failure modes (R1-5)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T23 | Beat model raises | tempo falls back to Essentia: `MODEL_FALLBACK` yellow at best; ERROR log names the model | unit CI | P0 |
| T24 | S-KEY raises | key from edma, `MODEL_FALLBACK` yellow; never green | unit CI | P0 |
| T25 | Both tempo estimators raise | red `NO_BEATS`, `WARP_UNAVAILABLE`; insert emitted | unit CI | P0 |
| T26 | Beat model returns NaN / inf / empty beats | red or yellow; never an exception that retries 3 times and hides the cause | unit CI | P0 |
| T27 | Model prints to stdout and to C-level fd 1 (nnAudio does) during a job | result unaffected; the IPC channel is not stdout | integ CI | P0 |
| T28 | Models return `None` for every estimator on real audio | red result with both dimensions red; alert | unit CI | P0 |

## F. Child lifecycle, attempts, failure (R1-6, R1-11)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T29 | **T17 poison file**: model always crashes the child (SIGSEGV via a fake) | exactly 3 attempts (attempts column 1,2,3), then red `?? BPM · ?? key !` result, `ANALYSIS_FAILED`, one insert event, alert raised; service stays up; next capture analysed normally | integ CI | P0 |
| T30 | `attempts` is committed **before** dispatch: kill the service (`CRATE_FAULT`) the instant the child starts | after restart `attempts` is already incremented | integ CI | P0 |
| T31 | Child hangs past the timeout (120 s configurable; test uses 2 s) | child and its process group SIGKILLed, attempt counted, retried; no zombie | integ CI | P0 |
| T32 | Child OOM-killed (exit -9 / 137) | same as crash; message in `last_error` | integ CI | P0 |
| T33 | Child exits 0 with no result / truncated / garbage / oversize message | attempt failure, never a partial result committed | integ CI | P0 |
| T34 | Child returns a result that fails `result.v1` (no `level`) | rejected (G6): attempt failure; **no level-less row** | unit CI | P0 |
| T35 | Child returns a *valid but different* capture id / stale job id (late reply from a killed attempt) | ignored; attempts not credited | integ CI | P0 |
| T36 | `kill -9` the service mid-job | child exits within 5 s (pipe EOF or ppid watch); `pgrep` finds no orphan | integ CI (linux+mac) | P0 |
| T37 | Restart after T36 | exactly one child running; job redone; one event | integ CI | P0 |
| T38 | Service stop (SIGTERM) mid-job | job back to `received` (not `analysis_failed`), `attempts` kept, child gone, stop returns in <= 10 s | integ CI | P0 |
| T39 | Three service crashes in a row mid-job (e.g. launchd restart loop during an upgrade) | the capture ends red `ANALYSIS_FAILED` with an alert (spec: attempts counted before dispatch). Documented, loud, not silent. See A5 | integ CI | P1 |
| T40 | Model files missing / sha mismatch at child boot | `/ready` 503 `models`; captures still ingest (202); **no capture silently waits forever**: red result + alert within N attempts or a `/status` error and notification (see A4) | integ CI | P0 |
| T41 | Child boot failure repeated: respawn back-off (no tight loop burning CPU / log) | <= 1 respawn per second, ERROR logged once per distinct failure | integ CI | P1 |
| T42 | Models loaded **once** per child across 10 jobs (K16 `load_count == 1`), child recycled only on crash / RSS cap | counter == 1 | integ CI (fake) + local (real) | P1 |

## G. Exactly one final state (R1-7, I1)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T43 | Normal capture | `received -> analyzing -> delivering`; one `capture.insert` event; `result_ref` file exists and parses | integ CI | P0 |
| T44 | `CRATE_FAULT` kill **after the result is computed, before commit** | restart: capture back to `received`, re-analysed, exactly one event | integ CI | P0 |
| T45 | Kill **after commit** (`after_event_append`) | restart: still exactly one event, state `delivering`; not re-analysed | integ CI | P0 |
| T46 | Result and event are one transaction: inject an exception in `append_insert` | state still `analyzing`/`received`, no `result` column set, no event | integ CI | P0 |
| T47 | Event insert with `clip_len_s` > 0 and `clip_path` pointing at an existing, complete `clip.wav` (fsynced before commit) | file exists at event time; byte-equal to the exact region (compare to `cut_clip` of F7) | integ CI | P0 |
| T48 | 20 captures uploaded back to back | events in arrival (created_at) order; 20 events; no gaps in `seq` per insert type | integ CI | P1 |
| T49 | Retry reuses `clip.wav` from the previous attempt | idempotent: same bytes, no error on existing file | unit CI | P1 |
| T50 | `analysis-<n>.json` per attempt, never overwritten by a later attempt of another n; failed write of the file does not block the commit (DB keeps the result) | as stated | unit CI | P1 |

## H. Copies agree (R1-8) and alerts (R1-10)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T51 | For a green, yellow and red capture: `result.level == captures.level == event.payload.level == capture.v1.level`; `color_rgb` matches the level; `needs_review` true iff yellow/red | equal (the F6 serializer follow-up) | integ CI | P0 |
| T52 | Yellow/red names contain `?` or `!`; green names contain neither (F8 will reject the plan otherwise) | holds over a table of 12 results | integ CI | P0 |
| T53 | `audit` flag: green + calibrating + `capture_id[-4:]` hex % 5 == 0 sets `audit` in the result, the row and the event; yellow/red never audit | holds on 40 ids | integ CI | P1 |
| T54 | `calibrating` copied from thresholds into the result and event | true while `calibrated=false` | unit CI | P1 |
| T55 | `analyzer_version` has `service, beat_this, skey, essentia, segmenter, signals_schema, thresholds` (G1 needs them); `segmenter == SEGMENTER_VERSION` | all keys present | unit CI | P1 |
| T56 | Yellow result -> `alerts.notify` called once with that capture id and level | called once | integ CI | P0 |
| T57 | Red results from every finalisation path (analysis failure, BUFFER_UNREADABLE, SILENT_CAPTURE, REGION_SPANS_TRACKS, timeout) each call notify once | 5 calls | integ CI | P0 |
| T58 | Green -> no notify, `needs_review` false | as stated | integ CI | P1 |
| T59 | `notify` returns False / raises | `ALERT_FAILED` recorded; the insert is still delivered | integ CI | P0 |

## I. `POST /v1/analyze` (R5; R1-9)

Request `analyze-request/1 {request_id, path, region?}`; response `result/1`. Error codes are UPPER_SNAKE (error.v1; spec text still says lowercase).

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T60 | **Same scorer as captures:** the same WAV analysed via `/captures` and via `/analyze` (no metadata) | identical `bpm/key/downbeat/system` levels and values | e2e CI | P0 |
| T61 | Cache key includes the **region**: analyse region A, then region B of the same file | different results (not the A result) | integ CI | P0 |
| T62 | Cache key includes `analyzer_version` (thresholds version, models): bump `thresholds.version` | miss, recomputed | integ CI | P0 |
| T63 | File edited (size changed) / replaced with same size but newer mtime / `touch -d` back to old mtime with different bytes | size+mtime change -> miss. Same size **and** same mtime with different content: known weakness; see A8 | integ CI | P0 |
| T64 | Cache hit | returns in < 100 ms, no model call (FakeModels counter), same `request_id` echoed per request | integ CI | P1 |
| T65 | **Never writes** next to or into the user's file: file bytes, mtime and its directory listing unchanged; no `clip.wav` created in the Live project folder; any temp work is under the state dir | unchanged | integ CI | P0 |
| T66 | No file path / not absolute / relative / `..` / empty / NUL byte | 400 `NOT_ABSOLUTE` (or `BAD_REQUEST`); no read attempted | unit CI | P0 |
| T67 | Path does not exist; is a directory; unreadable (chmod 000); broken symlink | 404 `FILE_NOT_FOUND` / 415 as appropriate; error text does not echo file contents | integ CI | P1 |
| T68 | Symlink to a WAV | resolved with realpath; cache keyed on the real path | integ CI | P1 |
| T69 | Non-audio file (`/etc/hosts`, a text file named `.wav`), truncated WAV, 0-byte file | 415 `UNSUPPORTED_AUDIO`; never a result; no stack trace in the body | integ CI | P0 |
| T70 | MIDI clip file / mp3 / m4a / aiff / flac as the Live clip file | per decision A6: either analysed or **415 with a clear message**; never a green on a decode that failed | integ CI | P0 |
| T71 | File with no `file_path` (device sends `path` null) | 400 schema error from the contract; the device-side `UNSAVED_CLIP` red is produced by F14 (see A7) | unit CI | P1 |
| T72 | 4-minute file, no region | segment capped at 120 s (`max_s`), `result.segment` says which 120 s; RSS stays within budget; < 60 s warm | integ local (real models) | P1 |
| T73 | Region `{start_s, end_s}` with `end_s <= start_s`, negative start, beyond the file | 400 `BAD_REQUEST`; never clamped silently (clamping = a different answer from the one asked) | unit CI | P0 |
| T74 | **Timeout**: model sleeps 70 s (test: configurable 3 s) | 504 `ANALYSIS_TIMEOUT` at the limit, retryable; the child is killed (not left running), the next request works, no result is cached | integ CI | P0 |
| T75 | **Priority**: a capture job is mid-analysis, then `/analyze` arrives; then 5 more captures are queued | `/analyze` runs before the queued captures; the running capture job still finishes and emits exactly one event; if the running job outlasts the 60 s, `/analyze` answers 504 (no lost capture) | integ CI | P0 |
| T76 | 3 concurrent `/analyze` plus 2 uploads | all complete; serialised through one child; no deadlock; no event duplicated | integ CI | P1 |
| T77 | Same `request_id` twice (device retry) | same answer; one analysis | integ CI | P1 |
| T78 | `/analyze` result has no `audit` (no capture id), `calibrating` per thresholds, a timeline built from the clip so a good file **can** reach green (m4) and a `TIMELINE_MISSING` is **not** raised | green possible; audit false | e2e CI | P0 |
| T79 | Two songs back to back in one file (DJ mix, hard cut, different tempos), no region | not green (phase jumps / drift / disagreement); candidate: red or yellow | e2e CI | P0 |
| T80 | `warp.markers` for a region: times relative to the **start of the file Live holds** (what Apply writes), not to the region start | marker 0 equals the first beat in file time within 2 ms | e2e CI | P0 |
| T81 | Failure of the analysis of an existing clip | red with the `? ` prefix on the **existing** name (m5/T17 reconciliation), never `?? BPM · ?? key !` | unit CI | P0 |
| T82 | Origin guard: `Origin: https://evil.example` -> 403; `Host: evil` -> 421; correct host, no Origin (the device) -> 200 | as stated | integ CI | P0 |
| T83 | Path to a sensitive file (`~/.ssh/id_rsa`) | 415 with no content in the message or log | integ CI | P1 |
| T84 | `/analyze` while the service is not ready (models missing) | 503 `NOT_READY` retryable, never a fabricated result | integ CI | P0 |

## J. Performance and load

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T90 | p95 ingest -> event over 20 captures of 180 s on the Mac | < 15 s (spec) | e2e local | P1 |
| T91 | Child at nice 10, 2 torch threads, peak RSS < 2 GB on 180 s (T13) | measured via `ps`/`resource` | integ local | P1 |
| T92 | 3 analyses while Live plays a busy set | no audible dropouts; recorded by the user | manual local | P1 |
| T93 | Ingest of a 256 MB upload while a job runs | ingest 202 latency not degraded > 20% (analysis must not hold the DB or the loop) | integ CI | P1 |
| T94 | Large buffer 96 kHz stereo s24, 180 s | decoded and segmented in the child; the **parent** never loads the whole buffer (RSS of parent flat) | integ CI | P1 |

## K. Real-model checks (local / macOS weekly)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| T95 | Synthetic click tracks at 70/85/92/128/140/171.43/174 via the real child | `warp_bpm` within 0.1% of truth; 85 and 171.43 are yellow `OCTAVE_AMBIGUOUS` (user ruling A) | integ local `slow` | P0 |
| T96 | Real 60 s music excerpt with a known key and tempo | green only if correct; if wrong the result must not be green | integ local `slow` | P0 |
| T97 | Whole loop with the F8 fake device: capture -> event -> ack -> `inserted` | end state exactly one, level and color as expected | e2e local | P1 |

## Cross-feature checks (integration time)

| ID | Neighbour | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|---|
| X01 | F6 | `pipeline_stub.py` deleted; `create_app()` default now builds the real pipeline; `/health` says `"pipeline":"real"` (not `stub`), `STUB_PIPELINE` warning gone, `ALERTS_NOT_IMPLEMENTED` gone only if F13 merged | as stated | integ CI | P0 |
| X02 | F6 | `/ready` `models` and `worker` checks reflect the child (alive, models loaded); stuck queue check still works | as stated | integ CI | P1 |
| X03 | F7 | F6's own slicer vs F7 `cut_clip` produce byte-identical `clip.wav` (F6 ruling A1, test X04 in that plan) | equal | integ CI | P0 |
| X04 | F5 | The registry test passes with F12 emitting `ANALYSIS_FAILED`, `BUFFER_UNREADABLE`, `ANALYZER_UNAVAILABLE`, `UNSAVED_CLIP` | no unlisted code | unit CI | P0 |
| X05 | F8 | Every red/yellow/green event from F12 passes F8's plan validation (name `?` rule, color matches level, last marker == `clip_len_s` within 2 ms, clip_path absolute `.wav`) | plan accepted | integ CI (node + python) | P0 |
| X06 | F8 | Failure insert (`BUFFER_UNREADABLE`) event: F8 behaviour with an unreadable clip (A9) | red track or `insert_failed` red + alert; never nothing | integ CI | P0 |
| X07 | F9 | `/status.needs_review` counts the new yellow/red captures; badge data path works | counts right | integ CI | P0 |
| X08 | F10 | Real-looking timeline with a `left` entry and duplicate same-track entries | handled per T10; no crash | integ CI | P1 |
| X09 | F11 | `extract_signals` output saved in `analysis-<n>.json` re-scores to the **same result** with `scoring.score` (G-gate re-scoring is valid) | equal | integ CI | P0 |
| X10 | F13 | After F13 merges: a yellow capture produces one notification via the mocked runner (no real osascript in CI) | called | integ CI | P0 |
| X11 | F16 | After F16 merges: sync enqueue fired after the commit; analysis latency unchanged when sync_dir is absent | as stated | integ CI | P1 |
| X12 | F17 | Review of a capture changes `needs_review` but never the stored result | result file unchanged | integ CI | P2 |
| X13 | F19 | `CRATE_FAULT` point names kept from the stub (`stub_analyzing` -> new name documented, `after_event_append`) so chaos scenarios still bite | names documented in plan.md | integ CI | P1 |

## Followups owned by F12, with the case that proves them

| Followup | Case |
|---|---|
| F6 m1 `clip_path` for analysis failure | T40, X06 (A9) |
| F7 C2 `failure_result` drops `SILENT_INPUT` | T22 (reason asserted when `SILENT_INPUT` is the cause) |
| F7 C5 `PEAK_MISMATCH` is only a plan note | T20 variant; A3 |
| F10 `left` null-identity boundary | T10, X08 |
| F9 S3 poison head record | out of scope (extension side); T29 covers the service side |
| F6 serializer: `capture.level == result.level` | T51 |
| F7 m4/T05 one-entry timeline over an unscraped change | T08 plus `TIMELINE_MISSING` check; stays yellow |
| F7 m6 stale reason texts | T18 asserts registry text matches |

## Open questions for the leader

1. **A1 (scoring location).** Is scoring done in the child or the parent? **Suggest the parent**: the child returns only `signals/1` + segment notes, the parent validates, scores with the live thresholds and commits. A child that returns a finished result can be wrong in ways the parent cannot check, and a threshold change would need a child restart. T34/X09 assume the parent scores; if not, the parent must still validate with `result.v1` and `scoring.check_signals`.
2. **A2 (alert wiring).** F12 deletes the stub, so it must call `ctx.after_delivery()` on every finalisation. **Suggest** keep `after_delivery` as the single place and add T56-T58 as a contract test, so F12 cannot forget a path.
3. **A3 (`PEAK_MISMATCH`, F7 C5).** The plan only carries a note. **Suggest** write it into `analysis-<n>.json` and the log, no level change (the samples are the truth; the meta peak is a hint). If the leader prefers more alerts: yellow `META_INCOMPLETE`.
4. **A4 (models missing).** If the weights are missing or corrupt, should a capture wait or fail? **Suggest** count a boot failure as an attempt with back-off, so the capture ends red `ANALYZER_UNAVAILABLE` plus an alert within about a minute instead of waiting silently (R1: loud). Add a one-line doc that such captures need a `redeliver` after the models are fixed. Alternative: stay `received` and alert once per 10 minutes. Silent waiting is the one outcome to avoid.
5. **A5 (attempts burned by service crashes).** Three service crashes mid-job turn a good capture into `ANALYSIS_FAILED`. **Suggest** accept it as specified (red, loud, rare) and note it in plan.md. A re-analyse command is a follow-up.
6. **A6 (formats for `/analyze`).** The default `load_audio` accepts only WAV/WAVEX. Live clips are often mp3, m4a, aif or flac. **Suggest** accept WAV, AIFF and FLAC (libsndfile) and reject everything else with 415 `UNSUPPORTED_AUDIO` and a message the device shows ("cannot analyze mp3 yet"); never decode through torchaudio. If WAV-only stays, the device must say so, and the user's Apply flow will fail on most real clips.
7. **A7 (`UNSAVED_CLIP`).** Who raises it? **Suggest** the device (F14), which knows the clip has no `file_path`; the service only owns the code in the registry. `/analyze` with no path is a 400.
8. **A8 (cache key).** Spec says `(realpath, size, mtime, analyzer_version)`. **Suggest** add the region and `st_ino` plus `st_mtime_ns`, and accept that an in-place edit with identical size and mtime_ns is out of scope. Region must be in the key (T61 is a likely bug).
9. **A9 (clip_path for failures, F6 m1).** F8 requires a non-empty string `clip_path`. **Suggest** keep clip_path pointing at the cut `clip.wav` whenever the buffer was readable; for `BUFFER_UNREADABLE` keep today's path and let F8's insert fail red with an alert (loud). A null path is a contract change; do it only if F8 learns to create a red `? capture failed` track.
10. **A10 (marker time base for `/analyze` with a region).** **Suggest** markers relative to the start of the **file**, because Apply writes them to a clip that holds the whole file; `segment` reports the region analysed.
11. **A11 (`/analyze` priority).** Priority means "next in the queue", not preemption of a running capture job. **Suggest** that, with the 504 documented for the case where a capture job is mid-run (worst case ~15 s, well under 60 s). A second child is not worth the RAM.
12. **A12 (`/analyze` and `/captures` share the child and the cache).** **Suggest** `/analyze` never writes to the library or the captures table; results cached in memory (LRU 32) and on disk under the state dir only.
13. **A13 (CRATE_FAULT names).** **Suggest** keep `after_event_append` and rename `stub_analyzing` to `analyzing`; document both for F19.
14. **A14 (child recycle).** **Suggest** recycle the child after 50 jobs or if RSS > 2.5 GB, to bound leaks (torch + essentia); counted as no attempt.
15. **A15 (track name after a track change).** `pipeline_stub.track_info` prefers the Samplette top-level artist/title over the timeline entry under the region. After a track change that names song A's title on song B's audio. **Suggest** F12 uses the run's timeline entry (`plan.track`) when its youtube id differs from `samplette.youtube_id`, and falls back to the Samplette fields only when they agree or the timeline is empty. This is naming only (never a level), P1.
