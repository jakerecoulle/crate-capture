# F8 review (R1): device brain

Reviewer: peer developer. Branch `team/f8-device-brain` @ 0415a05. Read: charter, implementation.md F8 row/§3.3/§5, wave2-rulings F8 + Cross-feature, event.v1/ack.v1/status.v1, lom.js (F2), plan/bench/test-plan, full diff.

Tests: `node --test 'device/test/node/*.test.mjs'` → **77/77 pass** (8.3 s, Node 24.13). Note: `node --test device/test/node/` as written in plan.md fails on Node 24 (a directory argument is treated as a module); use the glob or CI's file list.

## Verdict: **CHANGES REQUESTED**

Two blocking items. The core loop is sound. Acks are sent only after the lom.js result, and that result ends with readback. Stale or missing `stale` → `inboxed` with no Live call. An observer never runs ops. A pending ack blocks every poll. Rejections happen before any LOM op. The `..` guard runs before every send.

## Blocking

**B1. A persistent 400 on an ack makes a hot loop that rescans Live about 2000 times a second.** `main.mjs:178-190`, `:292`.
A non-retryable 400 drops `pendingAck` and returns `true`, but `afterInserter` is only advanced for 404 and 409 (`:187`). The event is still pending on the service (F6 A7), so the next poll returns it at once. lom.js then runs `find_clip_by_path` (a full scan of tracks and slots on Live's main thread), returns `duplicate`, the ack gets 400 again, and the loop repeats with no backoff.
- **Probe** (scratch test, since removed): a fake service that answers 400 on every ack for one seq. Result: **4087 lom.js requests and 4087 acks in 2 s**, still 1 track.
- **When it happens:** any brain/F6 schema disagreement on the ack body, for example F6 validating `readback` more strictly, or a stricter error-code rule. In Live this freezes the UI thread.
- **The test misses it:** F10/F11 uses a one-shot fault (`times=1`), so the redelivery succeeds.
- **Fix:** keep a per-capture or per-seq "rejected" set. Never re-run ops for a seq whose ack got a non-retryable 4xx. Skip it, or back off and raise a persistent UI error. Add a test with a persistent fault that asserts `lom.sent.length` stays bounded.

**B2. Two devices on one machine share one instance id, so the sticky lease cannot separate them.** `main.mjs:40-52`, `:417`.
`loadInstanceId` returns the same file uuid to every `node.script` on the machine. Concrete case: the device is in the default template and the user also drops it into the set, giving two copies in one Live set. The service's sticky lease (`takeLease`: `holder.instance === instance` → inserter) gives **both** copies `lease:"inserter"`. Both get every insert, and each copy has its own lom.js `QUEUE` (no shared serialization).
- In real Live, copy A's op list parks in `set_warping` (`waitMs` 100 ms, `lom.js:427-429`). Copy B's `find_clip_by_path` then finds A's half-built clip, its readback fails, and B returns `PREVIOUS_INSERT_FAILED`. Whichever ack lands first wins (F6 A5).
- **Result:** a good insert can end as `insert_failed` with a spurious red alert, and the other ack gets 409 `ACK_CONFLICT`. If timings differ, two tracks are possible. Acks also pass the 409 lease check for both copies.
- **Why tests miss it:** FakeLom runs each op list synchronously, so tests and bench never interleave. Bench 8a/V07 use two *different* random instance ids, so they do not cover this case.
- **Fix (needs a leader nod on A11):** keep the file id for the first process and take an exclusive lock next to it (`device-id.lock` holding the pid, with a liveness check). A second process that finds a live lock uses a fresh `crypto.randomUUID()` for its lifetime. The sticky lease then makes it an observer. Add a test with two brains sharing one FakeLive and one id file.

## Should fix

**S1. `verifyReadback` trusts whichever checks lom.js chose to emit.** `main.mjs:248-260`.
It requires "every check ok" but not *which* checks ran. lom.js skips checks silently in several places:
- `color_index` is skipped if `ex.color === null` or the level is unknown;
- `track_name` is never checked on the duplicate path, because `expectFromOps` has no `set_track_name`;
- `markers` is skipped if `planned` is empty.

A lom.js regression in any of these acks `inserted` without verifying name, colour or markers. The brain already knows the plan, so it should require `clip_name`, `file_path` and `color_index` (plus `track_name` on insert, and `markers` + `markers_equal_plan` when `warp.mode=markers`). It should also compare `rb.clip_name`/`rb.track_name` to the planned sanitized names and `rb.color_index` to `COLOR_INDEX[level]` itself. That is cheap defence in depth for R1-1.

**S2. Library-root check (A13) is effectively off.** `main.mjs:318-323`.
- `/health` is read once at boot only. If the service is down at boot (a common order: Live opens before launchd starts the service), `libraryRoot` stays null for the whole session.
- No schema or F6 endpoint returns `library_root` today, so the `..`-free check against "any absolute .wav" is the only fence.
- **Fix:** re-fetch `/health` after the first successful poll and after every recovery. Raise with the leader or F6 to add `library_root` to `/health`, and log once at WARN when it is absent.

**S3. `after` is the highest acked seq, not a contiguous watermark.** `main.mjs:172`, `:189`.
Take an out-of-order batch `[7,6,5]` (M09 says "process as given"). 7 acks, then 6's ack fails and goes pending, so the batch returns before 5 runs. `after` is now 7. On a service that picks `seq > max(after, cursor)` (as the fake service does, `fake_service.mjs:141`), seq 5 is never delivered again. Either send `res.cursor` / the lowest unhandled seq − 1, or confirm with F6 that `after` is ignored for pending inserts, and add B07 (replay of an older seq), which is still missing.

**S4. Missing P0 tests from test-plan.md:**
- K03 (track name differs → `READBACK_MISMATCH`);
- F01 (`create_audio_track` fails → failed ack, next event still runs);
- F09 (an exception inside `handleBatch` → loop continues, status `error`);
- R03 (`uncaughtException` → exit code 1);
- V04 as written: a slow FakeLom with poll timestamps against the op window. B10 only shows polls do not overlap each other.

**S5. Timeout accounting includes lom.js queue time.** `main.mjs:396`, `:229`.
`brain.exec` (F14 Apply) shares the lom.js queue and ignores `hung`. A slow Apply (or one waiting on `NEEDS_CONFIRM`) ahead of an insert counts against the insert's 15 s, giving a false `EXECUTOR_TIMEOUT` while the clip is then inserted correctly. Either serialize Apply through the brain (refuse while an insert is in flight or `hung`) or document it for F14.

**S6. The executor can stay "hung" with no way out.** `main.mjs:94`.
`lom.reset()` is never wired. If the `[v8 lom.js]` object reloads without Node restarting (patcher edit, or a v8 error that loses its state), the late result never comes. The brain then stays an observer with status `error` until the whole device reloads. Wire lom.js's `loadready` (or a `pong`) to `reset()`.

## Minor and nits

- **m1.** A 409 `NOT_LEASE_HOLDER` on an ack after a successful insert (`:183`) leaves our track in Live while the new holder inserts again in its own set. This cannot be avoided with a lease. Say it in the UI error text ("this capture may also appear in the other set").
- **m2.** `READBACK_MISMATCH` raised by the brain only (realpath of `file_path` differs, `:254-257`) leaves a green-looking clip in Live, because lom.js reported success and never ran `markFailed`. The service alert covers R1, but the clip itself is not flagged. Consider sending an apply-mode op to recolour it red with ` !`.
- **m3.** Request id `ev<seq>.<attempt>` restarts at attempt 1 on every boot (`:127`, `:226`). After a Node restart, a late result from the old process's `ev5.1` can resolve the new `ev5.1`. That is harmless today (it is a real readback of the same clip), but add a per-boot nonce.
- **m4.** `checkPath` (`plan.mjs:28-38`) rejects NUL but not other control characters (`\n`, `\r`) in paths. They are not an injection risk (ops are structured), but reject them for symmetry with A12.
- **m5.** A12 truncation followed by the flag check (`plan.mjs:96`) fails a non-green clip whose `?`/`!` falls past code point 64. Current clip names are short ("174 BPM? (87) · C maj"), so this is fine, but note it for F5's name builder.
- **m6.** plan.md test command, see the top note.

## Brief checklist (R1 focus)

| Case | Result |
|---|---|
| name / level / colour mismatch | Rejected pre-LOM (`NAME_FLAG_MISMATCH`, `COLOR_MISMATCH`, L03 no default to green). Post-LOM via lom.js checks only, see S1 |
| last marker ≠ `clip_len_s` | `WARP_PLAN_INVALID` (±2 ms); past-end markers are `INVALID_EVENT`. OK |
| missing `stale` | `inboxed`, 0 Live calls (S03). OK |
| timeout mid-ops | ack `failed EXECUTOR_TIMEOUT`; observer polls while hung; late result surfaced; redeliver → `duplicate`. OK; S5/S6 |
| service restart mid-poll | backoff, quick re-poll, pending ack retried before any poll. OK |
| two devices | different ids: OK (sticky). **Same machine: B2** |
| unknown event types | warned, not acked, `after` moved (Cross-feature ruling). OK |
| `..` paths | rejected in the planner and in the bridge before every send. OK |
| ack before readback | never; ack follows the lom.js result, which ends with readback. OK |
| duplicate insert | ack loss/crash → `duplicate` (T15 OK); B2 is the gap |
| ack loss | the pending ack blocks polling and retries with backoff; **a non-retryable 400 loops (B1)** |

---

## Author response (R1)

| Item | Status | Where |
|---|---|---|
| B1 4xx ack hot loop | **Fixed** (leader ruling): permanent per seq, no Live re-run, stored ack re-POSTed with backoff 1 s → 60 s, ERROR `ACK_REJECTED` + `onError`; watermark moves past it; a batch of only not-yet-due rejected seqs sleeps to the next step | `main.mjs` `deliverAck`, `repeatRejected`, `handleBatch`; tests B1, B1b |
| B2 shared instance id | **Fixed** (leader ruling on A11): random lease id per boot (`bootIdentity`), device-id = log label | `main.mjs` `bootIdentity`; test B2 (two copies, one file, one set → one inserter) |
| S1 trust lom.js checks | **Fixed**: `checkReadback` against F8's plan (track + clip name, color_index for the level, realpath, full marker set incl. exactly one tail, last = `clip_len_s`) | `checkReadback`; 16 table tests + brain K03 |
| S2 library root once | **Fixed**: re-read `/health` after boot and every recovery; WARN once if `library_root` is absent. **Logged**: F6 should add `library_root` to `/health` (no schema has it) | test S2 |
| S3 `after` not contiguous | **Fixed**: contiguous watermark over the batch, floored at the service `cursor` | tests S3, B07 |
| S4 missing P0 tests | **Fixed**: K03, F01, F09, R03 (`installCrashHandlers`), V04 | `review.test.mjs` |
| S5 Apply shares the timeout | **Fixed**: one lock for inserts and `brain.exec` (Apply); Apply refused `EXECUTOR_BUSY` while hung | test S5 |
| S6 hung forever | **Fixed**: `/lom/log "device ready"` clears it; while hung the brain pings lom.js and gives up on a request still silent 60 s after a later pong | tests S6 ×2 |
| m1 | **Fixed**: LEASE_LOST text says the capture may also be in the other set |
| m2 | **Logged** (needs lom.js): a brain-only READBACK_MISMATCH cannot recolour the clip red; the service alert covers R1. Proposal for F2: allow `set_clip_color`/`set_clip_name` on `$clip` found by path in a `mode:"flag"` request |
| m3 | **Fixed**: per-boot nonce in request ids (`ev<seq>.<nonce>.<n>`) |
| m4 | **Fixed**: any control character in a path → `BAD_PATH` |
| m5 | **Logged** for F5's name builder (flag must be within 64 code points) |
| m6 | **Fixed**: plan.md command |

`cd device && node --test $(find test -name '*.test.mjs' | sort)` → 194/194 pass.

---

## Re-review (R2) at b7c70b7: **APPROVE**

Tests: `node --test 'device/test/node/*.test.mjs'` gives **108/108**. All device tests (`find test -name '*.test.mjs'`) give **194/194**.

### Blockers, re-probed (scratch tests, since removed; default production `rejectBackoffMs` 1 s .. 60 s)

| Probe | R1 (0415a05) | R2 (b7c70b7) |
|---|---|---|
| **B1:** a 400 on every ack for seq A, then capture B, over 3 s, `after` honoured | 4087 Live runs + 4087 acks in 2 s | **2 Live runs (A once, B once), 3 acks, 6 polls**; B `inserted` |
| **B1:** the same, with the service ignoring `after` (it always redelivers A) | n/a | **2 Live runs, 3 acks, 5 polls**; B `inserted` |
| **B2:** two copies, one device-id file, one Live set, sticky lease | both inserter | different per-boot ids; one `ok`, one `observer` (author test B2, 5 captures → 5 tracks); confirmed by reading `bootIdentity` and `takeLease` |

B1 is fixed. The rejected ack is stored and re-POSTed with backoff (`main.mjs` `repeatRejected`). The event is never re-run in Live. A batch holding only not-yet-due rejected seqs sleeps instead of spinning. The watermark moves past it, so later captures keep flowing.

B2 is fixed. Lease identity is now `crypto.randomUUID()` per boot. `device-id` is only a label.

S1 is fixed. `checkReadback` checks against F8's own plan: names, `color_index` for the level, realpath of the file, and the full marker set with one tail marker. The K03 test is present. S3 (contiguous watermark plus `res.cursor`), S5 (one exec lock, Apply refused while hung), S6 (`device ready` and stale-after-pong reset) and m3/m4 are fixed and tested. F01, F09, R03, V04 and B07 tests are added.

### New finding from the B2 fix (should fix, not blocking)

**R2-1. Every Node restart now pauses inserts for about 60–90 s.** `main.mjs` `bootIdentity`, `maybeTakeOver`.
The restarted process has a new id. The old (dead) id keeps the sticky lease until it has been silent for 60 s, and the observer only checks `/status` every 30 s.
- **Probe:** with silence scaled to 2 s, the restarted brain was `observer` at boot and became `ok` after 3.0 s. Unscaled, that is up to about 90 s.
- **When it happens:** opening another Live set, a device reload, an A16 crash restart, or T15.
- **Effect:** captures in that window are delayed. If F6 marks "no inserter seen" as `created_offline`, they go to the Inbox instead of Live. No duplicates and no losses.
- **Cheapest fixes, either one:**
  1. Make the observer's status check adaptive (for example every 5 s once `last_seen_s` > 50).
  2. Persist `{instance, pid}` next to device-id and reuse the instance only when that pid is dead. That keeps B2 safe and gives instant resume.

  An F6 lease-release on stop would also help.

### Accepted as logged (not fixed)
- `library_root` in `/health`, pending F6. A WARN is logged once if it is absent.
- m2: recolouring the clip after a Node-only mismatch needs a lom.js op.
- m5: the 64-character flag rule.

None of these can cause a duplicate, a lost insert, or an ack sent before readback.
