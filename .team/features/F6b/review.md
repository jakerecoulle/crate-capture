# F6b review (lease release + 20 s TTL)

Reviewer: peer developer. Branch `team/f6b-lease` @ 7b897fb, PR #102.

## Verdict: **APPROVE** (rev 2, c160e24; see "Re-review" at the end). Rev 1 was CHANGES REQUESTED.

One blocking issue: the 20 s TTL is shorter than a live holder's real gap between renewals, so a second
Live instance can take over mid-insert and insert the same capture again. Everything else is sound. Release,
the disconnect fix and the SIGTERM fix are good work.

## What I ran
- `ruff check` + `ruff format --check`: clean.
- `CRATE_CI=1 pytest -m "not slow and not mac"`: **1335 passed, 24 deselected**. That matches bench.md.
- `test_f6b_lease.py` x7: 17/17 every run, 13-16 s each.
- Probe (fake clock, deleted afterwards): A polls and gets insert seq 1. The clock moves 21 s with no poll
  from A, because it is running its op list. B polls as `role=inserter` and gets `lease: inserter, events: [1]`.
  A's ack then returns **409**. That is a confirmed double insert.

## Blocking

**B1. TTL 20 s < a live holder's worst-case renewal gap, so a double insert is possible (R4 correctness).**
`service/src/crate_capture/config.py:37`, `service/src/crate_capture/events.py:167`, `.team/features/F6b/plan.md:20`
- The plan's margin counts only parked polls. The device sends **no poll while an op list runs**
  (`device/src/node/main.mjs:5`, A10). Inserts and F14 Apply share that lock (S5), with `opTimeoutMs` 15 s
  and `ackTimeoutMs` 10 s (`main.mjs:31,36`). Only the poll and the ack renew the lease.
- Failure scenario: a poll returns insert seq N at t0, the last renewal. A queued F14 Apply holds the exec
  lock for up to 15 s, then the insert op list runs for about 6+ s. Or the op list runs 15 s and the ack waits
  behind a busy SQLite writer. Either way, nothing renews the lease past t0+20. Instance B checks `/status`,
  which shows `inserter: null` after 20 s (`holder()` drops a silent holder), so `maybeTakeOver` fires. B polls
  as inserter, gets the unacked seq N redelivered and inserts it. A finishes, its clip is already in Live,
  and its ack gets 409 `NOT_LEASE_HOLDER`. **Result: two tracks for one capture.** Before F6b, the 60 s TTL
  covered this case (15 + 15 + 10 = 40 s worst).
- This gets worse once F8 adopts the plan's own suggestion (`holderSilenceS: 20`, `observerCheckMs: 5000`).
- Fix options, pick one:
  1. TTL >= 2*opTimeout + ackTimeout + one renew interval, so **45 s**, with renew 5 s. Release still makes a
     clean restart about 0.1 s; only the SIGKILL case goes from 20 to 45 s (still better than 100 s).
     Add a `load_config` comment or check that ties the TTL to the device budgets.
  2. Keep 20 s and add a cheap holder heartbeat (for example `POST /v1/lease/renew`) that the device sends
     every 5 s while the exec lock is held. This needs an F8 change, so it is the leader's call.
  3. Server side: do not count the lease as free while the holder has an insert that was delivered but not
     acked and is younger than op + ack budget. This is the most robust, but more code.
- Add a regression test either way: the probe above, asserting that B gets `observer` (or no seq N) at t0+21.

**B2. The 2-device / 20-capture test cannot see a double insert.**
`service/tests/integration/events/test_f6b_lease.py:211-218`
- It counts only acks that return 200 (`inserted.append`). Ack is first-wins, so duplicates there are
  impossible by construction. A real double insert is "a holder received the insert and ran it", followed by
  a 409. The test also acks immediately after the poll (no op-list delay), so the B1 window is never opened.
- It is still exactly 20 today, but only because release always follows the ack.
- Fix: count every `capture.insert` received under `lease == "inserter"` as executed, and assert that
  executed == 20 with no repeats. Add a variant with a sleep between poll and ack longer than TTL (with
  `_fast`, about 1.2 s) and a contender polling as inserter. That variant fails today and is the test for B1.

## Should fix

**S1. The bench's crash number is not what F8 users get.** `.team/features/F6b/bench.md:12`
The 20.1 s crash takeover needs B to keep polling `role=inserter`. F8 drops to `role=observer` after the first
observer answer (`main.mjs:507`) and re-checks `/status` every 30 s. Real worst case with F8 as shipped:
20 + 30 + 25 = about 75 s. State both numbers so the leader and the F8 author don't over-read it.

**S2. `post_release` parses any body as JSON.** `service/src/crate_capture/api/events.py:89`
There is no content-type check. A cross-site `text/plain` POST is stopped only by the Origin check, and that is
fine today. F17 A2 sets "require a JSON content type on POSTs" as the house rule for new state-changing POSTs.
Cheap to add here as well.

## Checked and OK
- **Release by a non-holder is a no-op.** `events.py:181` compares `lease_instance`. Unknown instance, no holder
  and a second release all return `released:false` with no write. Tested.
- **No double insert from a release race.** A poll that started as holder renews only (`may_take=False`) and
  breaks with `observer` when the lease moves (`api/events.py:65`), so a dying instance's parked poll cannot
  retake the lease. Ack still checks the holder, so a stale ack gets 409.
- **No lost capture.** An unacked insert is redelivered to the next holder (tested). Release does not touch
  cursors.
- **Renew 5 s vs the 25 s poll timeout.** The last loop query runs at poll return, so a parked holder's gap is
  at most 5 s plus query time. `2*renew <= TTL` is enforced. That part is fine; B1 is about the gap between polls.
- **Pure-ASGI `_Guard`.** It keeps the same checks and order. Non-http scopes (lifespan) pass through. No other
  middleware exists. `FileResponse` streaming is unaffected (and better without BaseHTTPMiddleware). The only
  `receive` consumer is `is_disconnected()` on a GET with no body. The service has no 499 handling (grep), so
  nothing changes there. The full suite is green.
- **SIGTERM.** `begin_shutdown` runs from uvicorn's loop-thread signal handler. `hub.notify` is safe there. C08
  is now tightened to < 3 s with an empty 200.

## Nits
- `events.release(conn, instance, now)`: `now` is unused.
- `cli.py`: subclassing `uvicorn.Server.handle_exit` relies on a semi-private hook. Pin or comment the uvicorn
  version it was checked against.

## Author response (rev 2)
- **B1 fixed.** Leader ruling: TTL 30 s + server-side in-flight binding (option 3). Delivered inserts stay bound to their
  instance until ack or `inflight_timeout_s` 60 s; lease expiry never re-delivers. Bound instance may ack after losing the
  lease. After the timeout (or release) the insert carries `redelivery: true` for the F8 orphan check. Your probe is now
  `test_b1_holder_slow_op_list_lease_expires_no_double_insert` (B takes the lease, gets no events, A's ack 200). Also
  `test_b1_inflight_timeout_redelivers_with_flag`, `test_b1_bound_insert_blocks_later_inserts_order_kept`, `test_b1_ack_renews_lease`.
- **B2 fixed.** Race test counts every executed insert, processes whole batches like F8, and has a `slow-op-list` variant
  (op 0.6 s > TTL 0.5 s). Verified it fails (21 executed) with the binding disabled.
- **S1 fixed.** bench.md now states F8-as-shipped vs F8-with-rev-2-defaults numbers.
- **S2 fixed.** Release requires `application/json` (400 otherwise); test added.
- **Nits fixed.** `release()` lost `now`; cli comment names uvicorn 0.58.
- Known cost: one insert in flight with a crashed instance holds back later inserts up to 60 s (order kept on purpose).

## Re-review (rev 2, c160e24): **APPROVE**

### What I ran
- `ruff check` / `ruff format --check`: clean.
- `CRATE_CI=1 pytest -m "not slow and not mac"`: **1341 passed**, 24 deselected.
- `test_f6b_lease.py` (23 tests): passed on each of the runs I saw complete (30-33 s per run).
- Fake-clock probes, deleted afterwards:

| Probe | Result |
|---|---|
| P1 A has an insert, silent 31 s; B polls as inserter | B holds the lease and gets **no events**. A's ack returns 200 and B gets nothing after it. **B1 fixed.** |
| P2 late ack: A silent 61 s, B gets it | `redelivery: true` reaches B; A's late ack is 409 `NOT_LEASE_HOLDER`; B's ack 200 |
| P3 release while in flight | B gets `redelivery: true` immediately; A's ack after that is 409 |
| P4 crash (no release) with 3 inserts, the first acked | B@31 s: lease, no events (seq 2 bound to A). B@61 s: seq 2 and 3, both `redelivery: true`. Order kept. |
| P5 A releases, then its own poll retakes | see N1 |

- B2: the race test now counts executed inserts (`test_f6b_lease.py:288-325`). The author verified that it
  fails with 21 executed when the binding is disabled.

### Should fix (cross-feature, not blocking F6b)
**S3. `redelivery: true` only helps once F8 acts on it.** `device/src/node/*.mjs` has no `redelivery` handling
(grep). A double insert remains possible in two cases:
- (a) Clean shutdown in the ack window. The insert lands in Live, the ack is in flight, SIGTERM runs
  `stop()` (`main.mjs:538`), which aborts the ack and then releases. `release()` unbinds at once
  (`events.py:197`), so B re-inserts.
- (b) An ack that can't land within 60 s.

The server side is correct. The leader should open an F8/F14 ticket: on `redelivery: true`, look for an
existing track for that capture_id before inserting. If one exists, ack `duplicate`.

### Nits
**N1. A self-retake after release leaves the insert unprotected.** `events.py:297-301`
`release()` sets `delivered_at=NULL` but keeps `delivered_to`. If the same instance's poll then retakes the
lease, `_bind` takes neither branch (`to == me`), so `delivered_at` stays NULL. If that instance then goes
silent past the TTL, the next holder gets the insert at once with no 60 s in-flight protection (P5: B@31 s got
seq 1). This is rare: release only happens at shutdown. Fix: when `to == me and at is None`, set
`delivered_at = now`.
- The docstring at `events.py:12` still says "TTL, 20 s".
