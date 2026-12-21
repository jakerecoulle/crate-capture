# F6b: lease release + shorter TTL (fixes F8 assurance major: ~100 s insert pause after Node restart)

Ruling: wave3-rulings A1. Branch `team/f6b-lease`.

## Why it paused ~100 s
Node restart = new random `instance`. Old instance still held the lease (TTL 60 s), and F8 only re-checks
`/status` every 30 s as observer, so up to 60 + 30 + 25 s poll.

## Changes
| File | Change |
|---|---|
| `config.py` | `lease_timeout_s` 60 -> **20** (TTL). New `lease_renew_s = 5` (server-side renewal cadence while a poll is parked). `load_config` rejects `lease_renew_s * 2 > lease_timeout_s` (margin >= 2 renewals per TTL). |
| `events.py` | `touch(..., may_take=True)`; new `release(conn, instance, now) -> bool`. |
| `api/events.py` | Long-poll loop re-touches every `lease_renew_s` (renews the holder; lets a waiting inserter-poller take a freed lease); returns early when the lease changes mid-poll; stops renewing once the client disconnected. New `POST /v1/lease/release {instance}` -> `200 {released, instance}`; notifies parked polls. |
| `api/health.py` | `/status.inserter.ttl_s` (additive). |
| `contracts/schemas/status.v1.json` | optional `inserter.ttl_s` (number). Only lease-related schema. |

### Renewal cadence vs TTL
- Before: renewal only at poll start, so gap = poll timeout (25 s, cap 30) > 20 s TTL: a parked holder would look dead.
- Now: renewed at poll start, every `lease_renew_s` (5 s) while parked, and on every ack. Max gap between renewals of a live holder = 5 s + query time + the client's gap between polls. TTL 20 s = 4x margin.
- A crashed holder: socket closes -> server sees disconnect at the next 5 s tick and stops renewing -> free after TTL. A waiting inserter-poller takes it at its next 5 s tick: worst case ~ 5 + 20 + 5 = 30 s.

### Lease rules (sticky kept)
- Holder keeps it while it renews. Others asking `role=inserter` get `observer`.
- Lease free when: released, or `now - lease_seen_at > lease_timeout_s`.
- A poll that **started as holder** only renews; if the lease was released under it, it returns at once with `lease:"observer"` and never retakes it in the same poll (stops a dying instance's parked poll from racing the newcomer).
- A poll that started as observer (with role=inserter) takes a free lease mid-poll and returns at once with `lease:"inserter"` + pending inserts.
- Release by a non-holder (or unknown instance, or no holder): 200 `released:false`, no change.

## Edge cases
- Release then same instance polls again: it may take the lease back (free lease, first come). Fine: release is for shutdown.
- Release with unacked in-flight event: the event stays unacked; the next holder gets it (existing redelivery).
- Bad body / bad uuid -> 400 `BAD_REQUEST`. Host/Origin guard applies as for all `/v1`.

## Tests
- unit: release by holder/non-holder/no-holder; takeover after release on next poll; TTL 20 expiry; renew-only after release; config validation.
- integration (real ASGI, threads): release followed by takeover within one parked poll (< 1 s); parked holder with 25 s poll keeps lease vs a contender (no flip); 2-device/20-capture race still exactly 20 inserts.
- chaos (real uvicorn subprocess): holder poller process SIGKILLed mid-poll, no release; contender gets lease within TTL + margin.

## For F8's author (device/ is not mine): what to call
```js
// client.mjs
releaseLease: (instance, opts = {}) => request("POST", "/lease/release", { body: { instance }, timeout: 2000, ...opts }),

// main.mjs, brain.stop(): release AFTER aborting the poll so the parked poll cannot renew it
async stop() {
  running = false;
  abort?.abort();
  await loopPromise;
  if (mode === "inserter") {
    try { await client.releaseLease(instance); } catch { /* service down: TTL (20 s) frees it */ }
  }
},
// DEFAULTS: holderSilenceS: 20 (or read /status inserter.ttl_s), observerCheckMs: 5000
```
SIGTERM/SIGINT already call `brain.stop()`. On `uncaughtException`, best effort: call `client.releaseLease(instance)` in `onFatal` before exit (fire-and-forget, the 50 ms exit delay may cut it; TTL covers it).

## Bench
`bench.md`: time from Node restart (release) to first insert of the new instance; time from SIGKILL (no release) to takeover.

## Rev 2 (review B1/B2, leader ruling)
- TTL **30 s** (`lease_timeout_s`), renew 5 s. Renewed by any holder request: poll (incl. parked ticks), ack. Release frees it.
- **In-flight binding**: a delivered insert is bound to that instance (`events.delivered_to/at`, migration 003) until acked or
  `inflight_timeout_s` (60 s, >= TTL enforced). Lease expiry alone never re-delivers it. The holder gets inserts only up to the
  first one bound to another instance (order kept). The bound instance may ack even after losing the lease.
- After the in-flight timeout, or after its instance released the lease, the insert goes out with **`redelivery: true`**
  (event.v1, optional boolean; sticky). Release unbinds at once: a clean restart is still ~0.1 s.
- `POST /v1/lease/release` requires `content-type: application/json` (wave-3 A2 house rule).

### F8 changes (rev 2, supersedes the DEFAULTS line above)
```js
// DEFAULTS
holderSilenceS: 30,      // = /status inserter.ttl_s; better: read ttl_s from /status
observerCheckMs: 5000,
// handleInsert(ev): before planning
if (ev.redelivery) {
  // F8 orphan check: a track for ev.capture_id already in the set (e.g. by clip name / result_ref)?
  // yes -> ack {status: "duplicate"}; no -> insert as usual.
}
```
Shutdown: unchanged (abort poll, then `releaseLease(instance)`).
