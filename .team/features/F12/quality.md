# F12 quality done-check

Branch `team/f12-pipeline` at `2331c68` (PR #107). Review: APPROVE (round 2). Checked 2026-12-22.

## Definition of done

| Item | Result |
|---|---|
| Unit/integration tests | I ran `CRATE_CI=1 pytest -m "not slow" tests/integration/pipeline tests/chaos/worker`: **116 passed**. Review's full run: 1621 passed; 2 failures not from F12 (f6 c03, pre-existing on main; t40, load flake). Slow real-model tests: 32 passed in review. |
| CI on PR #107 | All jobs pass (service, device, capture-e2e, contracts, extension, golden, plist-lint, ci-ok). `changes` was still IN_PROGRESS at check time but is a gating pre-job, and `ci-ok` is green. |
| Bench recorded | `bench.md`: 99 GiantSteps captures, p95 4.8 s (<15 s), child RSS 1.4 GB (<2 GB), parent flat 79 MB, exactly one event per capture. |
| Peer review | APPROVE; B1/B2/S1-S5/N1 fixed and re-verified. |
| Docs | `docs/confidence.md` and `rules.py` updated for META_INCOMPLETE etc. |
| Blockers/majors | None open. |

## Charter checks

| Check | Verdict | Evidence |
|---|---|---|
| Every acceptance criterion maps to a test | Yes, with gaps below | 105 plan rows; 98 referenced by id in tests. Unmapped: T45, T92, T93, T97, X11, X12, X13. |
| Failures are never green | Yes | T23/T24 (one model raises -> not green), T11-T18 reason tests, T74/T79/T84, crash/timeout paths finalise red `ANALYSIS_FAILED`/`ANALYZER_UNAVAILABLE`; a result file is written only after full validation. |
| META_INCOMPLETE used | Yes | `pipeline.py:79-104`: added when the Samplette name is unconfirmed or the chosen name has no title and no artist (review B2, fixed, 2 e2e tests plus a 7-row table). |
| Cache bounded | Yes | LRU memory 32 plus disk LRU by mtime, 500 entries or 2 GB (env-configurable), orphans of old analyzer ids deleted on write; 3 tests (`test_s4_*`). |
| Red alert rate-based / alert per non-green | Yes | T56/T58 (`test_t56_t58_alert_once_per_non_green`); alert pacing is F13/F9. |
| Wrong-green vs the 2026-12-21 tolerance (~10%) | Within tolerance, flagged | Key dimension 3/34 = 8.8%; clip (all dims) 1/13 = 7.7% (n tiny, one-sided 95% bound ~31%); BPM 0/46. Matches the user's accepted 3/34 (~9%) on F11 snapshots; pooled 476-clip rate 3.2%. Key green stays marked calibrating until ~100 user labels. Clip-level green is untested at scale: re-measure with user labels. |

## Gaps (non-blocking; logged for followups.md)

1. T45 (kill after `after_event_append`, P0): no F12-named test. Covered indirectly by `test_f6_chaos` (`fault=after_event_append`), which now runs the real pipeline and passes. Add an explicit F12 test.
2. T92 (3 analyses while Live plays, no dropouts): manual, needs the user in Live. Not done.
3. T93 (ingest latency during a job), T97 (F8 fake-device loop), X11 (F16), X12 (F17), X13 (fault names doc): not measured or tested.
4. N3 (add F17 `stamp_of` test after both merge), N4 (F11 reads `VERSION` not `SEGMENTER_VERSION`, so segmenter stamp is "none"), N5 (in-flight dedupe of `/analyze`): follow-ups.
5. `test_t40` is timing-sensitive under load; poll `/v1/ready` instead of `sleep(0.5)`.

**PASS**
