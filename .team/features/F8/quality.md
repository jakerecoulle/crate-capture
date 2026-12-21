# F8 done-check: device brain

Branch `team/f8-device-brain` @ 68e002b. Quality lead, 2026-12-21.

## Tests (run by quality, not taken from a summary)
`cd device && node --test $(find test -name '*.test.mjs' | sort)` -> **194 tests, 194 pass, 0 fail** (10 s, Node 24). F8's share is in `test/node/{plan,brain,review}.test.mjs`. Bench (`bench.md`) recorded with command and date.

## Acceptance criteria (spec section 6 F8)
| AC | Proving test(s) | Result |
|---|---|---|
| Plan equals golden op list per example event | O01, O01b (equals F2's Live-proven op list), O01c | pass |
| Ack only after readback | K02, A01/K01 | pass |
| Stale -> inboxed | S01/S04, S03 (missing `stale`), S05 | pass |
| Observer never inserts | V01, V02/V03/V05 | pass |
| Service restart mid-poll recovers | B03, B04, B05 | pass |
| T15 with FakeLom | D01/A06/T15, D05 | pass |
| `registerUi()` hook | U01/U04/U05, U02/U03 | pass |
| T14 no `clear_warp_markers` | O03-O06, G01 | pass |
| Followups: last marker at clip end; `PREVIOUS_INSERT_FAILED`; `..` paths | W03/A1, F08, P02 + bridge test | pass |

## Rulings
- 4xx ack rule: B1, B1b (persistent 400 -> <= 10 acks per scaled minute, one Live run, later captures flow); code logs `ACK_REJECTED`, raises `onError`, backs off 1 s doubling to 60 s. Pass.
- S1: `checkReadback` compares the readback to the brain's own plan; 14 rejection tests plus K03 end to end. Pass.
- A11/B2: per-boot `crypto.randomUUID()` lease identity; test B2 (two copies, same id file, one inserter). Pass.
- A14 (ack `ignored`) not applied because `ack.v1` has no such status; unknown types are warned and not acked (M01). Needs a contract decision (see gaps).

## R1 trace (test-plan R1-1..R1-16)
| R1 | Path | Proven by | Status |
|---|---|---|---|
| 1 | `inserted` without strict readback | S1 x14, K03, K04, K10/F04 | pass |
| 2 | level -> color mapping | O07/L01/L02, L05, L04/A3 | pass |
| 3 | non-green name without `?` | L09/A4, L09b | pass |
| 4 | warp none | W05, W06, W07, W08 | pass |
| 5 | markers < 2 / last marker | W01, W02, W03, W04, W10 | pass |
| 6 | stale | S01-S06 | pass |
| 7 | swallowed op failure | F01, F02, F03/K05, K06/K07, F05/F06, F07, F08, F09, F12 | pass |
| 8 | ack lost | A04/A05/A07/A09, F10/F11, B1 | pass |
| 9 | observer inserts | V01-V05, V04 | pass |
| 10 | replay double insert | D01-D05, B07 | pass |
| 11 | malformed events silent | O11, M01/M03/M09, M07 (all invalid examples), F07 | pass |
| 12 | op whitelist / injection | G01, G02/A12, O08/G04/G07, bridge validate | pass |
| 13 | UI hook crash | U02/U03, F09 | pass |
| 14 | Node dies, dot says ok | R03, R05, status strings in B03/F05 | pass (real `node.script` supervision is F14 and Live) |
| 15 | clip path | P01-P05, P04/A13, P07, K09/P08, m4 | pass |
| 16 | lease flapping, two sets | V06, V06b, V07, B2, bench 8a | pass; latest-wins lease double-inserts (bench 8b), F6 must keep the lease sticky |

## Definition of done
| # | Item | Status |
|---|---|---|
| 1 | AC mapped to tests | met (above) |
| 2 | Unit tests pass | met locally (194/194); CI run not seen by quality |
| 3 | Bench recorded | met (`bench.md`) |
| 4 | Peer review approved | met (R1 changes requested, B1/B2/S1-S6 fixed, R2 approve 68e002b) |
| 5 | Assurance plan passed | pending (running in parallel, not a block) |
| 6 | Docs | no F8 README/setup text; patcher wiring is in `bench.md` section 7 and belongs to F14. Logged as follow-up |
| 7 | No open blocker/major | none open; minors below to be logged |
| 8 | Traceability | R4, R9 stay `tested`; F8 portion built and tested, Live portion pending |
| M4L | Live rows | **not run**: F8-L90..L95 and SELFTEST rows 13/14 need a Live session. Status cap `tested`, not `verified`; BLOCK for release until signed |

## Gaps to log in `.team/followups.md` (none blocks F8)
1. Contract decision on unknown event types: add `ignored` to `ack.v1`, or drop A14 (F6/leader).
2. A13: `/health` has no `library_root`, so the clip-in-library check is off in practice (F6).
3. F6 must keep the lease sticky (bench 8b: latest-wins gives 21 tracks for 20 captures).
4. Live rows L90-L95 and SELFTEST rows 13/14 (F14 patcher wiring, F20 release).
5. Review minors: m1 (LEASE_LOST text should say the capture may also appear in the other set), m2 (brain-only READBACK_MISMATCH leaves a green-looking clip), m5 (64-code-point truncation vs flag position, F5 name builder).
6. `node --test <dir>` fails on Node 24: CI must use the file list.
7. F8 setup note (node.script wiring) for the one-page setup doc.

## Verdict: **PASS**
Every R1 path traces to a passing test, rulings B1/B2/S1 are implemented and tested, and no blocker or major is open. Status for R4 and R9 stays `tested` until the Live rows are signed.
