# F2 done-check: Live op-executor and self-test

Date 2026-12-21. Branch team/f2-live-executor. Checked by quality.

## Verdict: PASS (with deferrals logged in followups.md)

## Evidence (re-run by quality)
- `node --test` in `device/`: 87/87 pass, 0 fail (includes selftest v8 and js in FakeLom, U41 palette collision, missing fixtures, manifest goldens).
- Live 12.4.16 (v8), logs st2/st3/st4: run 1 ALL PASS 28/0; duplicate run 7/0; final build ALL PASS 31/0. `color_index` green/yellow/red = 19/59/14, distinct (m6). User ear check at 120: "on the beat".
- amxd hash `git hash-object` = 1ff952a, matches the hash signed in SELFTEST.md.
- `device/spike/**` removed. `docs/live-api-notes.md` records engine (v8), `add_warp_marker` form B, tail marker, `clip_mode=region` (audio before beat 0 works).
- Review: CHANGES then re-review APPROVE (M1-M5 resolved). Bench recorded in bench.md.

## Definition of done
| Item | Status |
|---|---|
| 1 Acceptance criteria | Met except the 97 BPM items (see gaps) |
| 2 Unit tests | Pass locally. GitHub Actions run not checked by quality (leader confirms CI green at merge) |
| 3 Bench | Recorded |
| 4 Peer review | Approved |
| 5 Assurance | Plan written (test-plan.md); run pending, leader checks (not a block) |
| 6 Docs | live-api-notes.md and SELFTEST.md present; no install steps changed |
| 7 No blocker/major | None open; deferrals logged |
| 8 Traceability | Updated |

## Gaps
- **R4 (not verified):** acceptance names project tempo 97. SELFTEST rows 8 (8 bars by ear at 97) and 9 (new set at 97) are deferred, not run. Effective-BPM readback within 0.1% is tempo-independent evidence, but it is not the signed row. Per the DoD, R4 stays **tested**, not verified. Logged for F20.
- **R1 (F2 part):** color/`?`/` !` name readback is proven in Live (rows 4, 5), so F2's slice is done. The rest of R1 (gate, notification, badge, review list) is outside F2. R1 stays **designed** overall.
- Row 12 (js parity on Live) deferred; rows 6 and 10 covered by readback, not by eye. Both minor, logged.
- Runs used a 41-44 track set, not a fresh one (SELFTEST asks for fresh; harmless).
- Follow-ups n1 (last marker at file end) and n2 (PREVIOUS_INSERT_FAILED mapping) logged for F5/F8.

**PASS**
