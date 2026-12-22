# F14 assurance (integration test)

Date 2026-12-21. Branch team/f14-device-ui merged with origin/main (F6b included). Tester: assurance.
Setup: real service (`crate-capture serve`, stub pipeline) with a temp HOME on port 47896 (never 47823); F14 Node brain (real `createBrain`, real `ui.mjs`, real `lom.js`) over the mock LOM (`FakeLive`); production poll defaults (25 s polls, 5 s observer check). No Ableton Live, no Ableton folders touched.

## Verdict: NO SHIP (one Major: scenario 5; the rest passes)

## Suites
| Suite | Result |
|---|---|
| `node --test` over device/test/{ui,node,lom}/*.test.mjs | 281 / 281 pass |
| `make test` (service) | 1507 passed, 25 deselected |
| `f14_patcher.py check` | OK (108 boxes, 117 lines) |

## Cases
| # | Case | Result | Evidence |
|---|---|---|---|
| 1a | Red capture through the real service: track and clip | PASS | track "Art – Song One", clip `?? BPM · ?? key !`, service state `inserted` |
| 1b | Green, yellow, red names, colors, doubt markers (mock service; the stub pipeline only makes red) | PASS | clips `120 BPM · C maj` 0x3DC300 idx 19; `120 BPM? (60) · C maj / A min?` 0xFFE600 idx 59; `?? BPM · ?? key !` 0xFF3636 idx 14 |
| 2 | Bare Apply posts no label; changed Apply posts one `source=apply`; repeat posts none (mock service: the real service has no /analyze or /reviews yet) | PASS | 0 posts after 2 bare Applies; 1 post after "half" (`bpm_verdict half`, `true_bpm 60`); clip `60 BPM · C maj ?` yellow; 1 post after a repeat |
| 3 | Two devices: observer insert disabled, reason shown (real service) | PASS | B status `observer`; `insert` and `insertAll` return `another set holds the inserter lease` |
| 4 | Crash in the ack window, redelivery (real service). Closes F6b Major | PASS | Holder inserted, ack lost, holder dead (no release). New device took over, got the event with `redelivery:true`, no second track (5 -> 5), one track holds the clip, ack `duplicate`, service state `inserted` |
| 5 | `stop()` releases the lease, other device takes over < 1 s | FAIL | `stop()` returned in 11 ms and the release was accepted, but the observer became inserter 46 s later (see C1) |
| 6 | Orphan renamed and colored, never deleted (real service) | PASS | empty track renamed `? capture failed`, red 0xFF3636, still present; capture inserted once on a new track; 0 delete calls |
| 7 | Legend loads | PASS | "What the colors mean" plus five lines; the second toggle clears it |

## Concerns
- **C1 Major (F8 owner, with F6b):** an observer takes over late after a release or a lease expiry. The observer polls with role `observer` and a 25 s timeout, and the poll does not wake on `/lease/release`. It reads `/status` only between polls (`observerCheckMs` 5 s). Measured: 46 s after a clean `stop()`; 60 s after a crash (TTL 30 s). Requirement 5 (< 1 s) is not met. R1 impact: captures wait in the Inbox, nothing is lost. Fix options: a short observer poll (<= 1 s), or the service wakes parked observer polls when the lease changes. The F14 `lease_release` unit test only checks the release call, so it did not catch this.
- **C2 Minor:** poll responses carry no `ttl_s` (`/status inserter.ttl_s` = 30 does exist). The brain falls back to `/status`; the plan claimed the poll's `ttl_s` wins.
- **C3 Minor:** the stub pipeline gives only red, and `/analyze` and `/reviews` do not exist in the service yet. Green and yellow inserts and the Apply and label paths ran on the mock service. Re-run 1b and 2 on F12/F17.
- **C4 Minor (observation):** track color stays 0; only the clip is colored. Check this against the spec in Live.

## Live-only checks left for the leader
L14a-c load; L15/L16 Apply and idempotence; L17 4-minute file and region units; L18 drop; L19 MIDI and unsaved clip; L20 more than 2 markers prompt and Cmd-Z; L21-L23 lists, audit and Inbox; L24 Node killed; L26/L27 guardrails and disk safety; L28 legend button; L29 lease with the real device (also look at C1). Button enable states are printed only, not wired.

## Developer response (2026-12-21)
- **C1 fixed.** Service: an observer poll returns at once when the lease is free (`lease_free: true`), parked
  non-holder polls wake at the holder's TTL expiry + 50 ms, and a disconnected poll no longer renews once more.
  Brain: takes the lease on `lease_free`, quick first inserter poll. Measured (real service, port 47894,
  production 25 s polls): 42-70 ms after `stop()`; crash 25.1 s after SIGKILL with TTL 30 (30.1 s after the
  last renew, < TTL + 2 s). Tests: device/test/ui/takeover_real_service.test.mjs,
  service/tests/integration/events/test_f14_observer_wake.py, device/test/ui/lease_release.test.mjs (C1).
- **C2 fixed.** Every poll response carries `ttl_s`.
- **C4 fixed.** New `set_track_color $track rgb` op (insert mode, own track only); the track takes the level
  colour, red on a failed insert. Apply still recolours the clip only (it never owns the track).
- C3 unchanged (needs F12/F17).
