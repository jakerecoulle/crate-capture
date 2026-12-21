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
