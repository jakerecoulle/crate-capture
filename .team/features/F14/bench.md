# F14 bench (Node + FakeLom; no Live)

Date 2026-12-21. Mac, Node v24.13 (CI runs Node 22). The real lom.js ran in FakeLom; the HTTP service was the
PanelService fake (F8 FakeService + the panel endpoints).

## Commands
```
cd device
node --test $(find test -name '*.test.mjs' | sort)      # 281 tests, 0 fail (after the review fixes; twice, no flakes)
node --expose-gc test/ui/bench_ui.mjs                    # numbers below
python3 tools/f14_patcher.py check                       # f14 patcher OK (108 boxes, 117 lines)
```

## Results
| What | Target (test plan) | Result |
|---|---|---|
| Render, 500-item lists (one paint) | not measured by the plan | 0.10 ms |
| Event-loop delay, 200-item lists reloaded 50 times while the brain inserts 20 captures | < 50 ms (T24) | max 6.2 ms, p99 4.3 ms; 20/20 inserted |
| Insert all, 20 inboxed captures (green/yellow/red), FakeLom | < 60 s (T35) | 31 ms, "20 of 20 inserted", 20 tracks, each keeps its level colour |
| Apply, 300-marker DRIFT_SEVERE plan on a selected clip | valid, ordered (T76) | applied in 104 ms, 300 markers in the clip, readback ok |
| 1000 `review.changed` + 200 selections | bounded heap, one handler (T75) | heap -517 KB (no growth); 1000 events -> 10 reloads (10 bursts, debounced) |

## Not measured here (Live only, see device/tools/f14_fixture_set.md)
- selection -> result within 60 s for a 4-minute file (needs F12 + real models): row L17.
- Apply and Insert latency in Live, supervisor restart, observe.js callbacks, live.drop path form.

## Assurance fixes (C1 takeover latency, C2 ttl_s, C4 track colour), 2026-12-21
Real service (`python -m crate_capture.cli serve`, stub pipeline) on a temp HOME, port 47894; two brains with
production poll settings (25 s polls, 5 s observer check) over the mock LOM. No Live, no sound.
```
cd device
node --test test/ui/takeover_real_service.test.mjs                          # TTL 6 s (renew 2 s)
F14_TAKEOVER_TTL_S=30 node --test --test-name-pattern=crash test/ui/takeover_real_service.test.mjs
cd ../service && uv run --frozen pytest -s tests/integration/events/test_f14_observer_wake.py
```
| Case | Before | Target | After |
|---|---|---|---|
| `stop()` releases, observer becomes inserter (status ok) | 46 s | < 1 s | 42-70 ms |
| Holder SIGKILLed (no release), TTL 30 s | 60 s | TTL + 2 s | 25.1 s after the kill (= 30.1 s after its last renew) |
| Holder SIGKILLed, TTL 6 s | - | TTL + 2 s | 5.1 s after the kill |
| Service: parked observer poll wakes after release (TTL 30 s) | 25 s timeout | < 1 s | 16 ms |
| Service: parked observer wakes after a silent holder (TTL 2 s, renew 1 s) | TTL + up to renew | - | TTL + 0.10 s |
| Service: SIGKILLed holder, parked contender (TTL 3 s), observer / inserter role | TTL + renew + renew | TTL + 2 s | 2.64 s / 2.61 s after the kill |

How: an observer-role poll returns as soon as the lease is free (`lease_free: true`; release already notifies
the hub); every parked poll that is not the holder wakes at the holder's expiry + 50 ms, not at the next renew
tick; a disconnected poll is detected before it renews (so the TTL runs from the crash). The brain takes the
lease on `lease_free` and makes its first inserter poll quick. Every poll carries `ttl_s` (C2). Inserts now
also colour the new track (`set_track_color`, legend colours; a failed insert turns its own track red) (C4):
not yet checked in Live (selftest manifest updated, re-run L14 selftest).
