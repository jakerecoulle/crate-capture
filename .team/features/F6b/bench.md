# F6b bench

Real `crate-capture serve`, default config (TTL 20 s, renew 5 s); pollers use F8's 25 s timeout.
`cd service && N=3 uv run python ../.team/features/F6b/bench_f6b.py`

| Scenario | Restart -> first insert of the new instance | Before F6b |
|---|---|---|
| Node restart, `release` called | 0.07 / 0.08 / 0.14 s | ~100 s (assurance) |
| Node SIGKILLed, no release | 20.10 / 20.15 / 20.08 s (= TTL) | 60 s TTL + F8 30 s status check |

- Holder parked 30 s (> TTL) with 25 s polls: still holder every run (in-poll renewal works).
- Crash case needs F8 to keep polling as inserter or check `/status` with `ttl_s`; above, B polls `role=inserter` throughout.
- Root cause found on the way: `@app.middleware("http")` (BaseHTTPMiddleware) hid client disconnects, so a dead
  client's parked poll kept renewing (lease never expired in a 20 s probe). Guard is now pure ASGI: lease freed 2.06 s
  after SIGKILL at TTL 2 s.
- SIGTERM with a parked poll: empty 200 in 0.18 s (was 500 after the 5 s graceful timeout).

Stability: `test_f6b_lease.py` (17 tests) x30: 30/30 passed. `CRATE_CI=1 make test`: 1335 passed, 24 deselected; lint clean.
