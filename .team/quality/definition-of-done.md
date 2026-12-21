# Definition of Done: crate-capture

Agreed basis between quality lead and leader (kickoff 2026-12-20; finalized at design review 2026-12-20, pending leader confirmation).
A feature is DONE only when every applicable item is true and evidenced in `.team/features/<id>/quality.md`.

## Universal items
1. Acceptance criteria in the feature spec are met, each mapped to a test in `.team/quality/traceability.md`.
2. Unit tests pass locally and in GitHub Actions (vitest for extension, pytest for service, node:test for device). Quality re-runs them; summaries are not trusted.
3. Bench test results recorded in `.team/features/<id>/` (command, date, output or screenshot path).
4. Peer review approved by a second developer; review notes saved.
5. Assurance test plan written and passed (integration run recorded).
6. Docs updated: README and the one-page setup doc if install/run steps changed.
7. No unresolved blocker or major concerns. Minors are either fixed or logged in `.team/followups.md` with an id.
8. Traceability row for each requirement touched is updated to the honest status.

## R1 silent-error gate (applies to any feature that produces or scores a BPM/key result)
- Every BPM and key result carries a green/yellow/red confidence; no result path may emit a value without one (test: schema/contract test fails on a missing or null confidence).
- Silent-error rate = wrong-but-green / all-green, measured on the golden set by mir_eval criteria, with a CI job that FAILS the build above the agreed threshold. Threshold fixed at design review (charter decision log): silent-error rate <= 5% with >= 30 gold greens (G3); until user labels exist, CI gates on synthetic fixtures at zero wrong-but-green (G5). Also fail CI if `calibrated=true` with < 30 gold greens.
- Report must also show false-alarm rate (correct-but-flagged / all flagged), per-class counts (n green/yellow/red), and a calibration table. A rate computed on too few greens is reported as "insufficient evidence", not as pass.
- Gate must be proven able to fail: a deliberately mis-thresholded or corrupted run (mutation test) turns CI red.
- Every yellow/red result produces all four alerts: clip color + "?" name, device "Needs review" entry, macOS notification, extension badge. Each channel has its own test (see traceability R1) or a manual checklist item where CI cannot run it.
- Synthetic fixtures may exercise the plumbing but do NOT count as evidence of the gate until user-labeled golden clips exist; status stays "tested", never "verified", until then.
- Failures of alert delivery are themselves loud (logged and surfaced), never swallowed.

## Max for Live (M4L) features: manual self-test checklist
Ableton Live cannot run in CI, so any feature touching `device/` additionally needs:
1. A device self-test button/routine that creates a track from a fixture WAV, reads back track name, clip name, clip color, warping flag, warp markers, and reports pass/fail in the device UI.
2. A manual checklist file `device/SELFTEST.md` (or `.team/features/<id>/selftest.md`) executed by a human or by the leader with the user on a Mac with Live 12.4.16, with date, Live version, device build hash, and per-item pass/fail:
   - Device loads from the frozen .amxd in the default template; Node for Max boots.
   - Event with absolute WAV path creates a new audio track, clip loads, names correct, color matches confidence.
   - Click-track fixture is on grid for 8 bars at project tempo (listen or visual check) with downbeat at beat 0.
   - Yellow/red result: "?" in clip name, red/yellow color, "Needs review" list entry.
   - Events sent while Node for Max is down are queued and delivered on boot (R9).
   - Clip select and file drop show key/BPM/confidence; Apply writes name/color/warp (R5).
3. Everything that CAN be tested without Live (JS logic with a mocked LiveAPI, WebSocket client, queue, event schema) has automated tests in CI.
4. Status for device-dependent requirements caps at "tested" in CI terms, and reaches "verified" only when the signed manual checklist is attached to the feature folder. The checklist result is stated explicitly in the release check; "not run" is a BLOCK for release, not a silent skip.

## Release-level items
- Every in-scope requirement R1-R9 is verified, or has a logged, leader-approved deferral.
- Deliverables 1-4 from the charter present: monorepo layout, setup docs + launchd plist + build scripts, golden-set harness + calibration report, green CI.
- All follow-ups in `.team/followups.md`; nothing in the charter dropped silently.
