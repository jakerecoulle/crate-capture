# F3b quality done-check (R1: silent capture, recording indicator)

Branch `team/f3b-silent-capture` @ be2c92f (PR #108). CI run 50876869517 at that SHA: all jobs pass (capture-e2e, extension, service, contracts, device, golden, ci-ok; plist-lint skipped). Audio tests not run locally (they play sound); CI logs used.

## Checks

| Ask | Result | Evidence |
|---|---|---|
| Recording state visible and honest in the popup | Met | `statusHtml`: "Recording" only when sound flows, else amber "No sound reaching the recorder"; unit test "1: no input..." |
| Recording state honest on the badge | **Not met (B1)** | `badge.ts`: `armed && inMark` gives red `REC` with no input-health check. With nothing audible anywhere there is no alert, so the badge says REC while the popup says no sound. `badge.test.ts` only tests REC vs other levels, never REC with dead input. |
| Errors clear when cause clears | Met | EMPTY_INPUT judged on the current run; e2e empty -> restore -> cleared and next capture clean; SIL shown as grey history once audio returns |
| A red cannot be hidden by a lower state | Met | ERR/SIL level 1 beats REC level 3 (unit tests, exhaustive precedence table); badge rendered before the notification is awaited (e2e with a 3 s notification hook) |
| Shortcut shown is the one bound | Met | popup reads `chrome.commands.getAll()` on every refresh; none bound -> "No shortcut set" link; unit test 2 |
| Every change has a test | Mostly | unit + e2e cover input guard, popup, badge precedence, ingest. Gaps: B1 above; a failed `start()` after getUserMedia keeping the old tab is untested (S1 tested only for the getMediaStreamId path) |
| Checklist short and accurate | **Not met (B2)** | see below |

## Blocking

**B1. Badge shows REC without sound.** Pass an input-health flag into `BadgeInput` (no sound since arming, or `no_input`) and show a non-REC state (for example amber `NO SND`) instead of red `REC`. Add a badge unit test and an e2e assertion. This is the user's "tell me when it's recording" complaint: the badge must not claim recording on a silent input.

**B2. Checklist step 7 is wrong.** `docs/checklist-chrome-capture.md` step 7 says muting the tab gives a red "silent capture" within 1 s. The charter (2026-12-21: SILENT_CAPTURE is peak-only), `docs/capture-notes.md:96` and the e2e test "muted tab is still recorded: NOT silent" all say a muted tab still captures audio. A user following step 7 will mark a correct build as failed. Fix: say muting must NOT raise the alert, or replace it with a real silent source (arm a silent tab while music plays elsewhere -> red CAPTURE_NO_INPUT). Also add one line for "popup says No shortcut set".

## Minor (log in `.team/followups.md`; no F3b entries exist yet)
- Real Chrome may give zero channels for an idle captured tab, so a paused sample could go red under EMPTY_INPUT (review round 2). Checklist step 2 is the check; record the result.
- REC red looks like error red; consider a distinct colour.
- No test for a failed `start()` after getUserMedia.

## Verdict: **BLOCK**
B1 and B2 are small. Everything else in the definition of done is met: CI green at the head SHA, review approved, bench recorded, docs updated.
