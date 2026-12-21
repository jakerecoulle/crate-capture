# F3b assurance (PR #108, code head be2c92f)

Verdict: SHIP WITH FOLLOW-UPS, conditional on the Major below being fixed first (leader may record a reason instead).

Method: no audio played locally. Evidence is CI run 50876869517 (all jobs pass; capture-e2e 30 passed) plus extension vitest on a clean worktree of be2c92f (25 files, 370 passed, 2 skipped). Popup and badge checked at unit level, non-audio. No browser launched.

| # | Case | Result | Evidence |
|---|------|--------|----------|
| 1 | Popup: Not armed, Armed (tab named, bound key), "No sound reaching the recorder", "Recording: title (host)" + timer | pass | popup-view.test.ts "not armed", "armed names the tab", "1: no input...", "recording with elapsed time" |
| 2a | REC badge appears on an open mark | pass | badge.test.ts D5 |
| 2b | Red error wins over REC, "?", "IN" | pass | ERR/SIL level 1 beats REC level 3; "?" is level 4; precedence property test |
| 2c | REC only while sound reaches the recorder | FAIL | lib/badge.ts: `armed && inMark` gives red REC with no input-health check; popup says no sound at the same time |
| 3 | EMPTY_INPUT on dead input, clears | pass with note | input-guard.test.ts B2 (1 empty block ignored, >=3 s alerts, audio clears, not latched); e2e #10 |
| 4 | No shortcut bound: "set one" link | pass | popup-view.test.ts "2:" in all states |
| 5 | CI: tone capture is non-silent WAV | pass | e2e #6 440 Hz +-1 Hz; #7 330/440/550/660 Hz rms 0.3535; #2 L 0.82 R 0.72; #8 cross-site iframe; #14/#15 SILENT_CAPTURE only at peak 0 |
| 6 | Existing suites | pass | all CI jobs green |

## Concerns
- Major: badge shows red REC on an open mark even when no sound reaches the recorder (case 2c), contradicting the popup. Owner: dev. Fix: pass input health into BadgeInput; show a non-REC state; add unit and e2e tests. Matches quality B1.
- Major: docs/checklist-chrome-capture.md step 7 says muting the tab raises a silent-capture alert; the peak-only rule and e2e #13 say it must not. A tester will fail a correct build. Owner: dev/docs. Matches quality B2.
- Minor: EMPTY_INPUT is driven by >=3 s of empty input channels while armed, not by the marked region. Region silence is SILENT_CAPTURE (peak 0). Spec wording differs from code. Owner: leader.
- Minor: a fresh recording with sound_s 0 shows the no-sound warning until first audio; may flash at start. Owner: dev.
- Minor: no real-browser popup/badge run locally (audio rule). Owner: assurance follow-up with stubbed capture.
- Minor: tsc --noEmit errors are in node_modules types only; not F3b.
