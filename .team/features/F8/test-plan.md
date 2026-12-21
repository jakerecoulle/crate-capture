# F8 test plan: device brain (Node for Max: long-poll, lease, plan, ack, backoff)

Written from the spec (§3.3 lease/ack/stale, §5 op whitelist, readback checks, guardrails, Node side; §6 F8; followups on `PREVIOUS_INSERT_FAILED` and the last-marker rule; F2 plan and quality notes) before F8 code. Author: assurance. Date 2026-12-21.
F8 turns a service event into Live ops and tells the service what happened. It does not decide values or levels (it must not), but it can launder a wrong answer (wrong color for a level, lost alert, `inserted` without a readback) or hide a failure (swallowed op error, ack lost).

Legend. Auto: **N** = node:test with a fake HTTP server (`http.createServer`) and FakeLom, **P** = property test (fast-check if available, else seeded loops), **FI** = fault injection, **S** = scripted by assurance, **X** = cross-feature, **L** = Live SELFTEST row (human, Live 12.4.16), **M** = manual.
Priority: **P0** = R1 / data loss / duplicate insert, **P1** = correctness, **P2** = polish.
Fixtures: valid event examples from `contracts/examples/valid`; `FakeLom` from F2 (`device/test/lom`); a `FakeService` that scripts the poll responses, records every request (method, path, headers, timing), and can stall, drop the socket, return 5xx or garbage.

## R1. Paths where a wrong answer could come out green, or a failure could go silent

| # | Path | Case |
|---|---|---|
| R1-1 | Device acks `inserted` without a passing readback, or compares readback loosely (name only; extra markers tolerated; color_index ignored) | F8-K01..K12 |
| R1-2 | Level -> `color_index` mapping wrong or defaulting (unknown/missing level falls to green; red mapped to yellow index) so the clip looks safe | F8-L01..L08 |
| R1-3 | Event `level` / `color_rgb` / `reasons` present but the plan builds a name without `?` for a non-green clip (service bug passes through) | F8-L09, L10 |
| R1-4 | Plan for `warp.mode == "none"` (failure, red) still sets warping/markers or Live's guessed warp is left unmarked and unflagged | F8-W05..W08 |
| R1-5 | Plan with fewer than 2 markers or a last marker not at the clip end (followup n1): Live plays the tail at its guessed tempo; readback only checks planned markers | F8-W01..W04 |
| R1-6 | Stale event handled by inserting anyway, or inboxed event loses its red state (no review path) | F8-S01..S06 |
| R1-7 | An op failure or timeout is swallowed: no ack, ack `inserted` after partial, or ack `failed` without a code; the service never learns and the red alert for the capture never raises | F8-F01..F12 |
| R1-8 | Ack lost (service down at ack time) and the device forgets it: capture stuck `delivering` forever | F8-A04..A08 |
| R1-9 | Observer/non-holder inserts (double track), or the device polls as inserter while executing | F8-V01..V08 |
| R1-10 | Replay after crash inserts twice (T15) | F8-D01..D05 |
| R1-11 | Malformed/unknown events dropped silently (no log, no UI) so a capture.insert is never acked | F8-M01..M09 |
| R1-12 | Op list contains something outside the whitelist or a destructive op (`clear_warp_markers`, delete, save, set tempo) through a crafted event field (path/name injection) | F8-G01..G10 |
| R1-13 | UI hook error crashes the loop (insert pipeline stops silently), or UI shows "ok" while the loop is dead | F8-U01..U05 |
| R1-14 | Node dies and the status dot still says ok; events pile up in the service unseen | F8-R01..R06 |
| R1-15 | Clip path from the event used unchecked: relative, `..`, a non-existent file, a path outside the library; Live creates an empty/wrong clip | F8-P01..P08 |
| R1-16 | Two Live sets/instances: lease flapping causes event delivered to A, ack 409, redelivered to B: two tracks in two sets, no one tells the user | F8-V06, V07 |

## Acceptance criteria mapped to cases

| AC (§6 F8) | Cases |
|---|---|
| Plan equals the golden op list for each example event | F8-O01..O12 |
| Ack only after readback | F8-K01..K12 |
| Stale -> `inboxed` | F8-S01..S06 |
| Observer never inserts | F8-V01..V05 |
| Service restart mid-poll recovers | F8-B01..B08 |
| T15 with FakeLom | F8-D01..D05 |
| Exposes a `registerUi()` hook | F8-U01..U05 |
| T14: no `clear_warp_markers`, markers removed one by one | F8-G01, O05 |
| Followup: last marker at clip end; `PREVIOUS_INSERT_FAILED` | F8-W03, F8-F08 |
| Followup: reject `..` paths in F8 before sending | F8-P02 |

## O. Plan builder (`plan.mjs`): golden op lists

Op order per §5: `find_clip_by_path`, `create_audio_track`, `set_track_name`, `create_audio_clip`, `set_warping`, `remove_existing_warp_markers`, `add_warp_marker` x n, `set_clip_color`, `set_clip_name`, `readback`.

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-O01 | Every `contracts/examples/valid` `capture.insert` event (green, yellow, red, stub red, DRIFT_SEVERE many markers) | Plan deep-equals a checked-in golden JSON; goldens reviewed by assurance | N | P0 |
| F8-O02 | `plan()` is pure: same event, same plan; no clock/random; frozen output | Equal across 100 runs | N/P | P1 |
| F8-O03 | Markers in the plan equal the event's markers exactly (order, values, no rounding, seconds not ms); `beat_time` and `sample_time` | Equal | N | P0 |
| F8-O04 | `set_warping` precedes `remove_existing_warp_markers` and `add_warp_marker` (S2: markers need warping on) | Order asserted | N | P0 |
| F8-O05 | **T14**: no op named `clear_warp_markers`; marker removal is only inside `remove_existing_warp_markers` and only on `$clip` created in this list | Pass | N | P0 |
| F8-O06 | Names: track name = `payload.track_name`; clip name = `payload.clip_name` byte-for-byte (including `?`, `·`, `–`, `!`, `(171)`) | Equal | N | P0 |
| F8-O07 | Readback `expected` built from the event: names, `color_index` (via the F2 table), warping 1, markers, `file_path == clip_path` | Equal | N | P0 |
| F8-O08 | Plan never contains `$track`/`$clip` references outside the lists created in the same plan (guardrail) | Pass | N | P0 |
| F8-O09 | Plan JSON size for a DRIFT_SEVERE clip (300 markers) | Builds; per-op timing under 15 s in FakeLom | N | P1 |
| F8-O10 | Event with extra unknown payload fields | Ignored | N | P1 |
| F8-O11 | Event with payload missing a required field (`clip_path`, `clip_name`, `track_name`, `level`, `color_rgb`, `warp`) | No plan; ack `failed` `INVALID_EVENT` with the message (R1-11); never a plan with defaults | N | P0 |
| F8-O12 | `result_ref`, `reasons`, `audit`, `calibrating` pass through to the UI hook, not to ops | Pass | N | P2 |

## W. Warp plan validation (followups n1, C8, S2)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-W01 | Warp markers < 2 with `mode:"markers"` | Reject: ack `failed` `INVALID_EVENT`; nothing created in Live (validation happens **before** any op) | N | P0 |
| F8-W02 | Markers not strictly increasing in `beat_time` or `sample_time` | Reject | N | P0 |
| F8-W03 | Last marker `sample_time` not within 10 ms of the clip end. **Needs the clip length**: from the event (`clip_len_s`?) or from the WAV header read by Node. **Ambiguity** A1 | Reject or `failed` with `WARP_PLAN_INVALID`; never inserted | N | P0 |
| F8-W04 | Marker `sample_time` negative or beyond the clip end; NaN/Infinity/strings (JSON can carry `1e999`) | Reject | N | P0 |
| F8-W05 | `warp.mode == "none"` (stub/failure result) | Ops: track, clip, name, color; **no** `set_warping` marker work; `add_warp_marker` absent; warping state as Live default is recorded in the readback and the ack is `inserted` with readback `warping` noted (decide). **Ambiguity** A2 | N | P0 |
| F8-W06 | `warp.mode == "none"` and level green (contradiction, service bug) | Reject (`INVALID_EVENT`) or insert as red. Never green+unwarped | N | P0 |
| F8-W07 | `warp.mode` unknown value | Reject | N | P1 |
| F8-W08 | Red stub capture: clip inserted, red color index, name `?? BPM · ?? key !`, `needs_review` visible in UI hook | Pass | N | P0 |
| F8-W09 | `clip_mode: "aligned"` (static fallback, not used): accepted only if event says so; plan uses the markers as given | Pass | N | P2 |
| F8-W10 | Two markers closer than 1 ms apart | Reject (Live merges them) | N | P1 |

## L. Level, color and name consistency

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-L01 | Level->index table equals F2's recorded values (green 19, yellow 59, red 14) read from `docs/live-api-notes.md` / a shared constants module; three distinct | Pass (m6) | N | P0 |
| F8-L02 | Event level `green`, `yellow`, `red` | Each maps to its index | N | P0 |
| F8-L03 | Level absent, null, `"GREEN"`, `"orange"`, 1, `[]` | Reject (`INVALID_EVENT`); never defaults to green | N | P0 |
| F8-L04 | `color_rgb` disagrees with the level (red level, green rgb) | Reject or use the level and log; **never** the rgb alone. **Ambiguity** A3 | N | P0 |
| F8-L05 | FakeLom returns a different `color_index` than expected (swapped yellow/red) | Readback fails -> ack `failed`, not `inserted` | N | P0 |
| F8-L06 | Readback color index equals expected but the three indexes were collapsed (all 14) in a hypothetical Live palette: startup self-check (`assertDistinct`) fails loudly | Pass | N | P1 |
| F8-L07 | Level `red` and `system.reasons` has `INSERT_FAILED` retried (redeliver): same mapping | Pass | N | P1 |
| F8-L08 | Calibrating green: still green color (the calibrating badge is UI only) | Pass | N | P1 |
| F8-L09 | Defense in depth: level yellow/red and `clip_name` has no `?` | Plan builds but the device logs an ERROR and surfaces "service sent unflagged name" in the UI; ack `inserted` still (the track is colored), **or** reject. **Ambiguity** A4: spec says device never decides names; assurance asks that it at least check | N | P0 |
| F8-L10 | Level green with `?` in the name | Allowed (not our concern); no crash | N | P2 |

## K. Readback and ack content

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-K01 | Readback all fields match | Ack `inserted` with the readback object | N | P0 |
| F8-K02 | Ack is sent only after the `readback` op returned; sequence recorded (no ack request before the readback op completes) | Pass | N | P0 |
| F8-K03 | Track name differs (Live renamed e.g. `1-Artist – Title`) | Ack `failed` (`READBACK_MISMATCH`) with the diff; **Ambiguity** A5: Live may prefix; F2 bench says exact | N | P0 |
| F8-K04 | Clip name differs | `failed` | N | P0 |
| F8-K05 | `warping == 0` | `failed` | N | P0 |
| F8-K06 | A planned marker missing | `failed` | N | P0 |
| F8-K07 | An extra marker present (leftover Live marker; Wave 1: set equality) | `failed` | N | P0 |
| F8-K08 | Marker `sample_time` off by 1.9 ms passes, 2.1 ms fails; `beat_time` off by 1e-7 passes, 1e-5 fails | Boundaries exact | N | P0 |
| F8-K09 | `file_path` differs (symlink/`/private/var`, trailing slash, case, unicode normalization NFC/NFD) | Strict equality fails; the bench must show what real Live returns (F20). Test records the policy. **Ambiguity** A6 | N | P0 |
| F8-K10 | Readback missing a field or a non-object | `failed` | N | P0 |
| F8-K11 | Readback marker count 300 passes within 15 s | Pass | N | P1 |
| F8-K12 | After a mismatch, the retry-once-markers path (§5 "On failure"): second attempt succeeds -> `inserted`; both fail -> clip kept, named with ` !`, colored red, ack `failed` `WARP_FAILED` with readback | Both branches | N | P0 |
| F8-K13 | Ack body validates `ack.v1`: `instance` uuid, `status` enum, `failed` has `error.code` UPPER_SNAKE, `readback` object | Pass | N | P0 |

## S. Stale events and the Inbox

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-S01 | `stale:true` | Ack `inboxed`; **no** LOM op (not even `find_clip_by_path`); no track | N | P0 |
| F8-S02 | `created_offline:true`, `stale:false` | Device trusts `stale` only (service computes at delivery); inserts. **Ambiguity** A7 (spec says "device acks a stale event inboxed") | N | P1 |
| F8-S03 | `stale` absent | Treated as not stale or as an invalid event? Assurance recommends reject (fail safe, loud). **Ambiguity** A7 | N | P0 |
| F8-S04 | `stale:true` with a red/yellow level: UI hook receives the event as `inboxed` with level and reasons so the panel can list it | Pass (R1-6) | N | P0 |
| F8-S05 | A stale batch of 20: acks in order, one per event, no insert, total < 2 s | Pass | N | P1 |
| F8-S06 | Inbox ack followed by a user "Insert" (redeliver non-stale) -> normal insert | Pass | N | P1 |

## F. Failure paths

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-F01 | FakeLom: `create_audio_track` fails | Ack `failed` `INSERT_FAILED` with detail; no clip ops; next event still processed | N | P0 |
| F8-F02 | `create_audio_clip` fails (bad file): track exists | Track renamed `? capture failed` and colored red (Wave 1), not deleted; ack `failed` `CLIP_CREATE_FAILED` | N | P0 |
| F8-F03 | `set_warping` never reaches 1 | Retry once, then WARP_FAILED branch (K12) | N | P0 |
| F8-F04 | LOM call throws synchronously / returns null / returns wrong type | Treated as failure with code; never `undefined` -> success | N | P0 |
| F8-F05 | Op list exceeds 15 s (FakeLom hangs) | Timeout: ack `failed` `OP_TIMEOUT`; later completion of the hung op list must not produce a second ack or a second insert; the next event is processed only after the lom executor is known idle (or marked unhealthy). **Ambiguity** A8 | N | P0 |
| F8-F06 | Hung then late completion creates a track after the timeout; redelivery arrives -> `find_clip_by_path` returns `duplicate` | One track | N | P0 |
| F8-F07 | Event 3 of 5 fails: events 4, 5 still processed; order of acks 1,2,3,4,5 | Pass | N | P0 |
| F8-F08 | `PREVIOUS_INSERT_FAILED` returned by `lom.js` (F2 code) | Mapped: ack `failed` with that code; UI shows red + "Retry" (calls redeliver API via client); not swallowed | N | P0 |
| F8-F09 | Unhandled promise rejection / exception in the loop | Logged ERROR, loop continues, UI shows error; process does not exit silently | N | P0 |
| F8-F10 | Ack POST returns 404 (event purged) / 409 (`NOT_LEASE_HOLDER`) | Dropped with an ERROR log and UI "ack rejected"; no infinite retry | N | P1 |
| F8-F11 | Ack POST returns 400 (bad body: our bug) | Logged ERROR, UI error, not retried forever | N | P0 |
| F8-F12 | Error message text with 10 KB or newlines/Unicode is truncated safely in the ack | Pass | N | P2 |

## A. Ack delivery, retries

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-A01 | Happy path: poll -> event -> ops -> readback -> ack -> next poll | Request order exact | N | P0 |
| F8-A02 | Same (seq, status) ack retried is 200 OK on the service; device treats 200 as done | Pass | N | P1 |
| F8-A03 | `duplicate` ack when `find_clip_by_path` hits | Ack `duplicate`, no ops after it | N | P0 |
| F8-A04 | Service down at ack time (connection refused) | Device keeps the pending ack in memory, retries with backoff; does not re-run the ops; does not poll new events as inserter until the ack lands (or polls but still holds). **Ambiguity** A9 | N | P0 |
| F8-A05 | Ack retried 10 minutes; service returns; ack lands; cursor advances | Pass | N | P0 |
| F8-A06 | Node killed with a pending ack: restart -> redelivery -> `duplicate` | One track (T15) | N | P0 |
| F8-A07 | Ack 5xx then success | Single ack accepted | N | P1 |
| F8-A08 | Ack timeouts (stalled socket) abort at 10 s and retry | Pass | N | P1 |

## V. Lease and roles

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-V01 | Response `lease:"observer"` with `capture.insert` events present (service bug) | Device does not run ops; logs ERROR; UI "observer" | N | P0 |
| F8-V02 | Response `lease:"observer"` with `review.changed` | Forwarded to UI hook only | N | P0 |
| F8-V03 | Status dot: `ok` (inserter), `observer`, `service down` transitions | Exact states and one per transition | N | P1 |
| F8-V04 | The device never re-polls as inserter while executing an op list (§3.3): record poll timestamps vs op start/end with a slow FakeLom | Zero polls inside the window; or polls use `role=observer` in that window. **Ambiguity** A10 | N | P0 |
| F8-V05 | An observer that becomes holder (holder died) starts inserting | Pass | N | P1 |
| F8-V06 | Ack returns 409 `NOT_LEASE_HOLDER` after the insert was done (another Live took over mid-op) | UI shows loudly "another Live instance took over"; no retry; event will be redelivered to the other (R1-16) | N | P0 |
| F8-V07 | Two Node instances against one FakeService (two sets): each capture ends `inserted` once, and the device UI of the loser warns | Count tracks in both FakeLoms == captures delivered | N | P1 |
| F8-V08 | Instance uuid persisted: restart reuses it; missing/corrupt store -> new uuid, no crash. **Ambiguity** A11 where it is stored in a frozen device | Pass | N | P1 |

## B. Polling, backoff, service restart

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-B01 | Request shape: `GET /v1/events?role=inserter&instance=<uuid>&after=<n>&timeout=25`; `Origin` header absent (not an extension) | Exact query | N | P0 |
| F8-B02 | Client timeout > server timeout (e.g. 35 s): an empty poll that takes 25 s is not treated as an error | No backoff on empty polls | N | P0 |
| F8-B03 | Service refuses connections: backoff 1, 2, 5, 10, 10, 10 s (fake timers); reset to 1 s after one success; status dot `service down` after the first failure, recovers on success | Sequence exact | N | P0 |
| F8-B04 | 5xx, 503 `NOT_READY`, invalid JSON, HTML body, 200 with `events` not an array | Backoff, logged; no crash; no event processed from garbage | N | P0 |
| F8-B05 | Service restarts mid-poll (socket closed) | Reconnect, re-lease (same instance), no duplicate processing, no skipped events | N | P0 |
| F8-B06 | **T16**: fresh device, `after=0`, service has acked history | Nothing replayed; no ops | N | P0 |
| F8-B07 | `after` hint: device sends max seq it handled, but never relies on it (service owns cursor): when the service replays an older seq the device processes it (find_clip_by_path guards) | Pass | N | P1 |
| F8-B08 | Stop/shutdown: `close()` aborts the in-flight poll, no further requests | Pass | N | P1 |
| F8-B09 | Many empty polls (1000) do not leak sockets/timers (handle count flat) | Pass | N | P2 |
| F8-B10 | Event arrives while backoff timer pending after an earlier failure: not applicable; verify no double poll loops after reconnect (exactly one loop) | One in-flight poll at a time | N | P0 |

## D. Dedupe and replay (T15)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-D01 | **T15**: insert done, device "crashes" before ack (kill the client object), new instance polls, same event redelivered | `find_clip_by_path` hit -> ack `duplicate`; exactly one track in FakeLom | N | P0 |
| F8-D02 | Same event delivered twice back to back in one batch | Second is `duplicate` | N | P0 |
| F8-D03 | Two different captures with the same `clip_path` (service bug) | Second `duplicate`; logged WARNING | N | P1 |
| F8-D04 | User deleted the track; `redeliver` event with a new seq, same path | Inserts again (find returns none) | N | P0 |
| F8-D05 | Replay of 20 events after a crash | Each `duplicate`, 20 acks, 0 new tracks | N | P0 |

## G. Guardrails and whitelist

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-G01 | Recording FakeLom: across all fixtures the set of op names is a subset of the whitelist; none of `delete_*`, `save`, `set_tempo`, `start_playing`, `clear_warp_markers`, `duplicate_*` | Pass | N | P0 |
| F8-G02 | Event fields containing quote/backslash/newline/NUL/emoji/RTL/very long (10 KB) in track or clip name | Names pass through JSON ops intact; no op injection; long names truncated by policy, or rejected. **Ambiguity** A12 | N | P0 |
| F8-G03 | `clip_path` containing spaces, quotes, `#`, `%`, non-ASCII | Passed unmodified | N | P1 |
| F8-G04 | Only the track at index -1 and slot 0 are addressed; no other track ids appear | Pass | N | P0 |
| F8-G05 | `lom.js` rejects an op not in the whitelist (F2 U-test) - device passes a forged op list: rejected, ack `failed` | Pass | N | P1 |
| F8-G06 | Apply path (F14) is out of scope: F8 never builds ops without `create_*` | Pass | N | P2 |
| F8-G07 | Plan never reuses `$track` across events (state does not leak between events) | Pass | N | P0 |
| F8-G08 | Transport/tempo: no op touches them | Covered by G01 | N | P0 |

## P. Path validation (followup: reject `..`)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-P01 | Relative path `clip.wav`, `./x.wav`, `~/x.wav` | Ack `failed` `NOT_ABSOLUTE` before any op | N | P0 |
| F8-P02 | `/Users/x/../y.wav` or any `..` segment | `failed` `BAD_PATH` | N | P0 |
| F8-P03 | Empty, null, non-string, 5000 chars | `failed` `INVALID_EVENT` | N | P0 |
| F8-P04 | File does not exist / is a directory / is 0 bytes (FS check in Node) | `failed` `CLIP_MISSING`; never create an empty clip. **Ambiguity** A13: Node can `fs.stat`; spec silent | N | P0 |
| F8-P05 | Extension not `.wav` | `failed` | N | P1 |
| F8-P06 | Windows-style path / `file://` URL | `failed` | N | P2 |
| F8-P07 | Path outside the configured library root | Rejected if a root is configured (config in device settings?) else recorded as gap. **Ambiguity** A13 | N | P1 |
| F8-P08 | Path with symlink: allowed, compared by exact string in readback (see K09) | Pass | N | P1 |

## M. Malformed and unknown events

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-M01 | Unknown `type` (`capture.cancel`) | Ignored with WARNING in UI log; no ack (spec: only inserts ack). Cursor not stuck? **Ambiguity** A14 | N | P1 |
| F8-M02 | `review.changed` | No ack; UI hook notified | N | P0 |
| F8-M03 | Event missing `seq` or `capture_id` | Skipped with ERROR; loop alive. Cannot ack without seq | N | P0 |
| F8-M04 | `seq` not an integer / negative / duplicated in one batch | Defined | N | P1 |
| F8-M05 | Schema version fields: unknown payload fields tolerated, unknown major version `result_ref` ignored | Pass | N | P2 |
| F8-M06 | `events` of 20 large payloads (300 markers) | Pass | N | P2 |
| F8-M07 | Validate each event against `event.v1` using the shared validator before planning | Invalid -> ack `failed` `INVALID_EVENT` (if seq present) | N | P0 |
| F8-M08 | Prototype pollution/`__proto__` keys in payload | No effect | N | P2 |
| F8-M09 | A batch with events out of seq order | Processed in given order; acks per seq | N | P1 |

## U. UI hook (`registerUi`)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-U01 | `registerUi(handlers)` receives status changes, event received/inserted/failed/inboxed, and errors with the same event data | Calls recorded | N | P0 |
| F8-U02 | Hook throws on every call | Loop continues; error logged once per N seconds; inserts continue | N | P0 |
| F8-U03 | Hook is async and never resolves | Does not block polling or ack (fire and forget with a timeout) | N | P0 |
| F8-U04 | `registerUi` not called (F14 absent): default no-op, logs to Max console via `post` shim | Pass | N | P1 |
| F8-U05 | `registerUi` called twice: replaces or errors, never double-fires | Pass | N | P2 |

## R. Node lifecycle and Max environment

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F8-R01 | `max-api` module absent under `node --test`: module has an injectable `maxApi` shim; real import only when running in Node for Max | Tests run without Max | N | P0 |
| F8-R02 | Node version: tests run on Node 22 (CI); record `process.version` inside Node for Max in Live 12.4.16 (bundled Node may differ; `fetch`, `AbortSignal.timeout`, ESM `.mjs` must work there). **Ambiguity** A15 | Bench records it (L) | L | P0 |
| F8-R03 | Crash loop: process-level `uncaughtException` handler posts to Max console and exits non-zero so the patcher's restart (5 tries per 5 min, then "Node stopped - click to restart") engages. Test the exit code and the message sequence the patcher watches. **Ambiguity** A16: the restart logic is in the .amxd (F2/F14 files) not in F8's files | Pass | N | P0 |
| F8-R04 | Status outlet: `ok`, `observer`, `service down`, `error` messages exact strings for the patcher | Pass | N | P1 |
| F8-R05 | Events remain in the service while Node is down (R9): FakeService holds 3 events, Node starts, processes all | Pass (T15 variant) | N | P0 |
| F8-R06 | Time: 10 minutes of service downtime then back: first poll within backoff cap (10 s) | Pass | N | P1 |

## Live rows (SELFTEST additions for F20, not F8-blocking; F8 bench must list them as pending)

| ID | Row |
|---|---|
| F8-L90 | Frozen device boots Node; first poll seen in service log with instance id |
| F8-L91 | Real `capture.insert` from the real service creates a track within 3 s; readback pass; ack seen in `/status` |
| F8-L92 | Quit/relaunch Live with 2 events queued (service up): both stale -> Inbox (`created_offline` true), not inserted |
| F8-L93 | Kill Node for Max process while Live runs: patcher restarts it; events queued meanwhile are delivered once |
| F8-L94 | Duplicate check across a Live crash/reopen of the set with the clip present |
| F8-L95 | `file_path` readback string for a path with spaces and non-ASCII equals the event's (K09) |

## What the author's bench must show (`.team/features/F8/bench.md`)

1. `node --test` output with counts; list of golden op-list files and the example events they came from.
2. A full transcript of the fake-service session: poll, insert, readback, ack; stale -> inboxed; observer ignored; ack 409; restart mid-poll; kill before ack -> `duplicate`. Request log with timestamps.
3. Table of the level -> color_index map used, its source constant, and evidence that it equals F2's SELFTEST values.
4. Proof of the 15 s timeout path (fake timers) including the late completion case.
5. Proof that validation rejects every bad input in W, P and L before any LOM op (op log empty).
6. If any run happened inside Live (even a single event), the `process.version` and the first poll; otherwise state "not run in Live" explicitly.
7. Decisions on A1..A16.

## Ambiguities and spec gaps for the leader

- **A1.** The clip length is not in the event, so "last marker at the clip end" (followup n1) cannot be checked in F8 unless the event carries `clip_len_s` or Node reads the WAV header. Add the field to `event/1` payload, or specify the Node read.
- **A2.** Observable behaviour when `warp.mode == none`: does the clip stay warped by Live's guess? Readback `warping` expectation.
- **A3.** Precedence of `level` over `color_rgb`.
- **A4.** Whether the device validates `?` in names (cheap defense in depth).
- **A5.** Does Live ever alter names (numeric prefixes)? F2 bench says exact; keep strict.
- **A6.** Path normalization of `file_path` readback by Live.
- **A7.** `stale` vs `created_offline` fields; behaviour when `stale` is absent.
- **A8.** Executor state after timeout (hung ops): can a second op list start while the first is running in Live?
- **A9.** Pending-ack policy: block polling or not.
- **A10.** What does the device poll as, during execution (spec: must not poll as inserter): skip polling or poll as observer?
- **A11.** Where the instance uuid is persisted in a frozen `.amxd`.
- **A12.** Name length and character policy.
- **A13.** FS checks in Node for Max (`fs.stat`) and library root config.
- **A14.** Unknown event types and the service cursor.
- **A15.** Node version inside Live 12.4.16.
- **A16.** Ownership of the restart supervisor (patcher in `CrateCapture.amxd`, owned by F2/F14).

## Counts

About 150 cases: 12 plan, 10 warp validation, 10 level, 13 readback, 6 stale, 12 failure, 8 ack, 8 lease, 10 backoff, 5 replay, 8 guardrails, 8 paths, 9 malformed, 5 UI, 6 lifecycle, plus 6 Live rows; the R1 table has 16 paths.
