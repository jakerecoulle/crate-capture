# F13 assurance (integration test)

Branch team/f13-alerts @ f24a83b (origin tip, includes main merge). Date 2026-12-21. Assurance.
Fake notifier only (`alerts.set_runner`); no real osascript. Real service in-process on port 47899, temp HOME/library.

## Verdict: SHIP WITH FOLLOW-UPS

## Results
| Case | Result | Evidence |
|---|---|---|
| Full service suite (`-m "not slow and not mac"`) | pass | 1420 passed, 25 deselected |
| One red | pass | 1 banner at t=0.2 s |
| One yellow | pass | 1 banner immediately |
| 3 yellows in 10 s | pass | clip 3 at once; clips 4+5 merged "2 captures need review" at +10 s |
| Red storm, 8 in 8 s | pass | 5 immediate, "3 more red captures" at +10 s; pending 0, none lost |
| Reds every 5 s, yellow pending | pass | yellow 21 sent 10 s after yellow 20 (t=191.3), 0 pending |
| Notifier failure | pass | `/status.alerts.ok=false` + `last_failure_at`; `ALERT_FAILED` in last_errors with capture_id; ok recovers to true on next success |
| Shutdown mid-summary | pass | 2 pending yellows flushed as one banner on shutdown, pending 0 |
| SERVICE_UNREACHABLE x3 | pass | 1 banner, 3x True |

## Concerns
- Minor: `notify_system` (SERVICE_UNREACHABLE) has no production caller yet; dedupe verified by direct call only. Owner: F9/F15 wiring.
- Minor: no real banner seen on screen (review N4); osascript exit 0 can hide disabled notifications. Owner: user / F20.
- Minor: bare `pytest` on a Mac runs the `mac` marker (review S4). Owner: leader.
- Note: a shared scratch worktree was deleted by another agent mid-run; first S6 run failed from that, rerun clean.

No blockers, no majors.
