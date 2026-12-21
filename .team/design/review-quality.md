# RE-CHECK (after commit f352a22): PASS

B1 resolved (`/status.needs_review`, 30 s alarm poll, four badge states tested). B2 resolved (F3 owns minimal background/popup; F9 extends in wave 2). M1 resolved (macOS weekly + tags). M2 resolved (xvfb `capture-e2e` job, local-only fallback is honest "tested (local)"). M3 resolved (F-measure dropped; accuracy regression gates added). M4 resolved (fused value follows agreeing pair; T18/T19 added). M5 still stands as a user question.
Residual minors: m5 amendment (no rename, `? <original name>`) contradicts T17's `?? BPM · ?? key !`; reconcile when F12 is built. Remaining minors are in followups.md. Traceability: R1/R2 no longer blocked.

---
(Original review below; its BLOCK verdict is superseded.)

# Design review (quality): crate-capture

Reviewed: `design/implementation.md` (synthesis v1 plus S2/S3 fold-ins) against `charter.md`, decision log, DoD. 2026-12-20.

**Verdict: BLOCK.** Two blockers, both small spec edits (no redesign). Re-check is a quick re-read once the leader amends `implementation.md`. Nothing in the charter was dropped silently; every R1-R9 maps to features and tests (see `quality/traceability.md`).

## Blockers

| # | Gap | Where |
|---|---|---|
| B1 | **R1 extension-badge channel has no data path.** F9 says the badge shows the "red/yellow review count", but the extension is never told a result's level. No endpoint, poll or alarm is specified (`/status` has no review count; `GET /captures?needs_review=true` is not named for the extension). Without it the 4th alert channel cannot be built or tested. Specify: SW alarm polls `GET /v1/captures?needs_review=true&limit=1` (or add `needs_review` count to `/status`) and F9 tests that call | §3.1, F9, §9 R1 |
| B2 | **F3 cannot meet its own acceptance.** F3 must arm by action click and handle hotkeys (SW work), but `entrypoints/background.ts` and `popup/**` are owned by F9 (wave 2), and F3's Owns excludes them. The W1 user test (steps 7-8: Arm, "Popup -> Download WAV") is therefore unbuildable in W1. Fix: F3 owns a minimal `background.ts` and popup (arm, hotkey, Download WAV); F9 extends them in wave 2 (or split files) | §6 F3/F9, §7 W1 |

## Major

- M1 **R7 / $0 risk: macOS nightly CI on a private repo.** macOS minutes bill at 10x; a nightly of 10+ min exceeds the free allowance (~200 macOS min/month). Cap cadence (weekly + tags) or confirm the user's plan; charter says cost needs the user. §7 "CI cost", F18
- M2 **R2 proof is in no CI job.** F3's Playwright suite (region +/-50 ms, 440 Hz, SPA survival) needs headed Chrome and tab capture; F1 lists only tsc/vitest/build and F18 nightly lists install + estimator smoke. Say where it runs, or mark R2 "tested" local-only. F1, F3, F18
- M3 **R3 downbeat accuracy is claimed but unmeasurable.** §9 promises a "downbeat F-measure", but `review/1` carries only `downbeat_ok: bool` and §4.6's report sections omit accuracy. Drop the claim or add downbeat times/labels. §9 R3, §3.2 review, §4.6
- M4 **Fusion reasons say "META_RESOLVED" but the value is not resolved.** When `t_meta` matches one estimator but not `A=t_bt`, `value=A` and `m=1` (warp at the wrong tempo, yellow) despite metadata plus ES agreeing; same for key. Safe for R1 (yellow) but wrong for R3/R4. Either fuse toward the agreeing pair or rename the reason. §4.3 vs §4.4 B-G3, K-G2
- M5 **Labeling burden vs gate.** G3 needs >=30 gold greens, G4 needs green fraction >=0.3, so ~100 hand-labeled clips (design doc said ~50). Surface to the user with the labeling-date question. §4.6, Q13

## Minor

- m1 `calibrated = true` with < 30 gold greens does not fail CI; add a gate (G3 should also fail "calibrated but insufficient"). §4.5, §4.6
- m2 At 30 greens, 0 errors still gives a 95% upper bound ~9.5% > 5%; the gate uses the point estimate. State this in `calibration-report.md` so "verified" is not over-read. §4.6
- m3 Knobs are tuned on the same gold labels the gate uses (no held-out split); audits stop once `calibrated`, so no ongoing SER monitor. §4.4 knobs, §4.5 audit
- m4 `/analyze` has no timeline, so §4.1 step 4 gives `TIMELINE_MISSING` yellow: Analyze-in-Live can never be green. Define the file-path case. Also unsaved clips with no `file_path`, and whether yellow `/analyze` results notify. §4.1, §3.1, F14
- m5 Warp/op list when analysis failed (no `A`) is unspecified; `ANALYZER_UNAVAILABLE` (F6 stub) is not in §4.4's reason list. §4.5, §5, F6
- m6 F2 records `color_index` per level but never asserts green/yellow/red map to three distinct indices after Live's palette snap. F2
- m7 R1 DoD: `ALERT_FAILED` surfaces only in `/status`; nothing user-visible. Also SELFTEST "events queued while Node is down" row (DoD) is not in F2/F14 acceptance. §4.4, F13, F2
- m8 Public datasets (user-approved) have no feature or location (`~/Dev/crate-capture-data`) in F11; §8 Q1/Q2 are stale (already answered in the decision log). §8
- m9 F16 does not say which files are copied (WAV, meta, result JSON per Q10) and whether inboxed/dismissed captures sync. Extension outbox has no size cap or loud alert. §6 F16, §3.4
- m10 Required-check branch protection (F1) may be unavailable on a private repo on the Free plan; path-filtered required checks can hang as "pending". Check before claiming "failing PR blocks merge". F1
- m11 Charter wording gaps vs design: R9 says the *device* queues; design queues in the service log (accepted decision, note in docs). R6 "cloud" = sync folder (accepted). Non-Samplette tab capture (user decision) has no test. R7 "no paid service" audit has no named test. Deliverable 1 (create private GitHub repo) has no owner feature.

## R1 coverage check

| Piece | Covered by | Status |
|---|---|---|
| Level on every BPM/key/downbeat/system result | G6 + contract tests, F0 | ok |
| Rules (green = all conditions, red list, else yellow) and T-tests | F5 (T1-T3, T5-T7, T10-T12) | ok |
| Clip color + "?" name | F5 naming (T12), F2 readback, SELFTEST | ok (m6) |
| Device Needs review list | F14, F6 `GET /captures` | ok |
| macOS notification | F13 | ok (m7) |
| Extension badge | F9 | **B1** |
| Silent-error gate, false-alarm, per-class counts, calibration table, "insufficient evidence", mutation test | §4.6, F11 | ok (m1-m3) |
| Synthetic never "verified"; `calibrating` badge; 1-in-5 audit | §4.5, decision log | ok |

## Decision log reflected in spec

All entries are reflected (Q1-Q4 gate, 180 s / Alt+Shift+S, persist-before-ack, long-poll + lease + 2 h stale, LS-fit BPM, windowed S-KEY, exact region + warp marker, octave/relative never green, metadata never raises, silver never gated, no harvesting, contracts/ folder, sync folder). Only stale text: §8 (m8). The PM agent decision is outside the spec (fine).

## Testability of acceptance criteria

All F0-F20 criteria are testable; device-dependent ones are explicitly manual (SELFTEST) and cap at "tested" per DoD. M2 and m10 are the only criteria whose test location is unclear.
