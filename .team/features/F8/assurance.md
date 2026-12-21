# F8 device brain: assurance (integration test)

Date 2026-12-21. Branch `team/f8-device-brain` at 68e002b, merged with main 08590be in a throwaway worktree (`scratch/f8-it`, not main, removed after). Tester: assurance. Everything ran on mocks (F2's real `lom.js` under F2's `FakeLive`, a fake HTTP service). The real Live was not touched.

## Verdict: SHIP WITH FOLLOW-UPS

No blocker. No path was found where F8 acked `inserted` for a failed or mismatched insert, inserted twice, or inserted without the lease. One Major (already logged as a follow-up, but worse than recorded) and four Minors.

## Existing suites on the merge
| Suite | Result |
|---|---|
| `node --test device/test/node/*.test.mjs` | 108/108 pass |
| all `device/test/**/*.test.mjs` (F2 lom + F8) | 194/194 pass |
| `uv run pytest -m "not slow and not mac"` (service, contract) | 722 passed |

## Method
Own harness in `.team/features/F8/it/` (written without reading the author's `fake_service.mjs` beyond its header):
- `svc.mjs`: fake service, real HTTP. event.v1 events, ack.v1 acks, `/events` long-poll with `after` as a hint, sticky lease (holder keeps it until silent), `/status`, `/health`, fault hooks (kill mid-poll, drop an ack, reject all acks with 4xx, garbage). Logs every request to JSONL.
- `rig.mjs`: device = real `createBrain` + real `lom.js` in `FakeLive`. Can tamper with what lom.js answers, hang the executor, or change the mock Live (name truncation, collapsed palette, dropped marker adds).
- `run_main.test.mjs` (45 tests), `run_extra.test.mjs` (10 tests), `prod_timing.mjs` (production-default timing, real clock), `validate_wire.py` (jsonschema against `contracts/schemas`).
- Run: `cd device && WIRE=/tmp/w.jsonl node --test ../.team/features/F8/it/run_main.test.mjs`, then `cd service && uv run --frozen python ../.team/features/F8/it/validate_wire.py /tmp/w.jsonl ../contracts`. Scenario parameters are scaled (poll 1 s, lease silence 0.4 s) except where marked PROD.

## Results (all pass unless stated)
| # | Case | Result | Evidence |
|---|---|---|---|
| IT1 | 20 captures (green/yellow/red mix), 2 devices on separate Live sets | pass: 20 inserts total, observer 0, 20 acks `inserted`, one ack POST per event | `run_main` IT1 |
| IT1b | same, 2 devices on ONE Live set | pass: 20 tracks, 20 `create_audio_track` calls | IT1b |
| IT1c | holder dies silently, observer takes over | pass: 5 + 7 tracks, 12 acks, no duplicate | IT1c (with lease silence scaled, see M1) |
| IT2a | service killed mid-poll, 2 events appended while down, restart same port | pass: `service down` shown, nothing inserted while down, 3 tracks after, status back to `ok` | IT2a |
| IT2b | service drops the first ack before recording it | pass: ack re-sent, one track | IT2b |
| IT2c | restart that loses the lease row | pass: re-lease, no double insert | IT2c |
| IT2d | service dies exactly on the ack | pass: stored ack replayed, Live ran once | IT2d |
| IT2e | Node restart with ack pending (T15) | pass: new boot acks `duplicate`, one track | IT2e (lease silence scaled, see M1) |
| IT3a | executor times out mid op list | pass: ack `failed` `EXECUTOR_TIMEOUT`; no inserter poll while hung; 2nd capture waits (no 2nd op list sent); late result makes one track and no second ack; capture after recovery inserted; Retry gives `duplicate`, no extra track | IT3a |
| IT3b | timeout after track+name but before clip, then Retry | pass for T15 (exactly one clip, ack `inserted`); leaves an empty orphan track (m2) | IT3b prints `PART(EMPTY), PART(clip)` |
| IT4 | every ack rejected with 400, 422, 403 | pass: `ACK_REJECTED` raised on each attempt; attempt gaps double (153, 254, 455 ms with a 100 ms base); Live ran once per event; later captures still inserted; service never recorded an ack | IT4 |
| PROD ack | same under production defaults | gap is the 25 s poll timeout, not 1 s/2 s (m1): attempts at 0, 25, 50, 75 s, 4 `ACK_REJECTED`, 1 Live run | `prod_timing.mjs ackreject` |
| IT5 | readback mismatch x {green, yellow, red}: track name, clip name, color_index, extra marker, missing marker, marker 5 ms off, warping 0, file_path wrong, file_path missing, readback absent, `checks` list with a false item while status `inserted` | pass (29 cases): every one acked `failed` with UPPER_SNAKE code; never `inserted`/`duplicate`; no `onInserted` UI call | IT5 x29 |
| IT5b | mismatch from the mock Live itself: names truncated to 5, collapsed palette, marker adds dropped | pass: ack `failed` each | IT5b |
| IT5c | lom.js failed with junk code and a 10 KB message with NUL | pass: code UPPER_SNAKE, message bounded | IT5c |
| IT6 | `stale` missing / `true` / `null` / `"false"` / `created_offline` only | pass: first four `inboxed` with zero Live calls; `created_offline` alone inserts | IT6 |
| IT7 | 15 bad paths: `..` (middle, end, leading), `.`, relative, `~`, empty, non-string, 5000 chars, `file://`, NUL, `.mp3`, symlink out of library_root, missing file | pass: all acked `failed` (`BAD_PATH`, `NOT_ABSOLUTE`, `INVALID_EVENT`, `CLIP_MISSING`); zero op lists sent; zero LOM mutations | IT7 |
| IT8 | unknown types `capture.cancel`, `totally.new` between inserts | pass: WARN logged, `UNKNOWN_EVENT_TYPE` to UI, never acked, later inserts fine, under 25 polls in 1.5 s at a 1 s poll timeout (no hot loop) | IT8 |
| X1 | mismatch once, then Retry | pass: `duplicate`, one track | run_extra |
| X2 | marker adds dropped 1, 2, 3, 100 times | 1-3 recovered by lom.js retry -> `inserted` (2 markers); 100 -> `failed` `WARP_FAILED`, clip red (14) | run_extra |
| X3 | forged ops (`delete_track`, `clear_warp_markers`, `set_tempo`, `save`, bad args, no id, `..` path) via `brain.exec` | pass: all rejected by lom.js/bridge, 0 LOM calls | run_extra |
| X4 | calibrating green; green name with `?`; yellow name without `?` | green inserted; both name-flag mismatches `failed` `NAME_FLAG_MISMATCH` (stricter than plan L10, see N1) | run_extra |
| X5 | 20 captures x 300 markers | pass: 20 tracks, all `inserted`, 1.7 s | run_extra |
| X6 | ack 409 `NOT_LEASE_HOLDER` | pass: `LEASE_LOST`, no ack retry, no re-run, device becomes observer | run_extra |
| X7 | observer path | pass: observer inserted nothing | run_extra |
| X8 | 240 empty polls, handle count | pass: 14 -> 10 (no growth) | run_extra |
| X9 | UI hook throws / never resolves | pass: 3 inserts continue | run_extra |
| X10 | HTML 200, `events` not an array, 503 | pass: nothing processed, `service down`, recovers and inserts once | run_extra |

## Contract validation (every message F8 sent)
`validate_wire.py` over 443 polls, 179 acks, 146 op lists, 71 health/status calls (`it/validate_wire.out.txt`):
- 179/179 acks valid against `ack.v1` (118 `inserted`, 3 `duplicate`, 4 `inboxed`, 54 `failed`; each `failed` has an UPPER_SNAKE `error.code`; `instance` is a uuid).
- 443/443 poll queries valid (`role` enum, uuid `instance`, integer `after`, `timeout`); no `Origin` header on any request; ack content-type JSON.
- 152 events the service served validated against `event.v1`; the 11 invalid ones are the deliberately malformed negative inputs of IT6/IT7/IT8 (missing/null/string `stale`, relative paths, unknown types).
- Every op list the planner built (all `insert`, ids present) uses only whitelisted ops, only `$track`/`$clip` created in the same list, and no `..`. The 6 "violations" the script lists are the forged ops that test X3 injected on purpose; none came from F8's planner.
- There is no schema for the lom.js op list or the poll response in `contracts/`; those were checked by rule (spec section 5 whitelist) only.

## Concerns
| ID | Severity | Failure scenario | Evidence | Owner |
|---|---|---|---|---|
| M1 | **Major** (already in `followups.md` as "minor, 60-90 s"; I rate it Major and it is longer) | After any Node restart (device reload, opening another set, crash restart, Live relaunch), the new boot has a new lease id (B2), is `observer`, and does not insert until the old id's lease expires. Captures made in that window carry `created_offline` (no inserter poll) and land in the Inbox instead of Live. Every session start hits this. | `prod_timing.mjs lease`, production defaults: **99.5 s** from restart to the first insert (60 s service silence + 30 s observer check + poll granularity). Not the 60-90 s in the review. | F8 + F6 (lease release on stop; or adaptive `/status` check; or pid-keyed id reuse, review R2-1) |
| m1 | Minor | Rejected-ack "backoff" (1 s, 2 s ... 60 s) is not what the user sees. Re-POSTs ride on redelivery, and the device resets `after` to the service cursor on every empty poll, so retries come every 25 s, forever. `ACK_REJECTED` is raised each time (UI noise) and the capture stays `delivering` in the service. No loss, no duplicate. | PROD ack: attempts at 0, 25, 50, 75 s | F8 |
| m2 | Minor | Timeout partway through the op list leaves an empty orphan track; Retry adds a second track (T15 invariant holds: one clip per path). Also known m2: after a readback mismatch the clip in Live keeps its level colour while the service says `insert_failed`/red (no lom op to recolour). | IT3b `PART(EMPTY), PART(clip)` | F2/F8 |
| m3 | Minor | A mismatch that is permanent (Live truncating names, collapsed palette) makes every Retry fail again. Correct and loud, but there is no escape except deleting the track. | IT5b, X1 | F14 (UI copy) |
| m4 | Minor | Real F6 is not on main (`service/src/crate_capture/api` absent), so the lease, `after`-as-hint, stale-at-delivery and cursor rules were tested against my reading of spec 3.3, not the real service. If F6 treats `after` differently, m1 and the T15 results may change. | `ls service/src/crate_capture` | leader: rerun IT1, IT2, IT4, M1 against F6 at release |
| N1 | Note | F8 rejects a green clip name containing `?` or `!` (`NAME_FLAG_MISMATCH`); plan L10 said allowed (P2). Stricter, loud, fine unless F5 ever emits a legitimate `?` in a green name. | X4 | quality |
| N2 | Note | Not run: Live rows F8-L90..L95 (frozen device, real Node version, file_path readback with spaces/non-ASCII), 1000-poll socket soak (240 polls ran, flat). These belong to F20. | n/a | F20 |

## Cases from the plan not exercised by me beyond the author's tests
F8-O* goldens, W*, L01-L05, K03-K13, V*, B01-B08, P* and the rest are covered by the author's 108 tests (all pass on the merge) and by the scenarios above; I did not re-derive the goldens. Plan IDs with no direct hit in either suite: B09, G05/G06/G08, K11/K12, L06-L08/L10, M06, O12, P06, R02/R04/R06. Of these I exercised G05 (X3), G08 (whitelist check on every op list), K12 (X2), L08/L10 (X4), M06 (X5), P06 (IT7), B09 (X8, short). Left to Live: R02.
