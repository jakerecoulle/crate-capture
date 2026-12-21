# F3 review: extension capture core

Reviewer: peer developer · branch `team/f3-capture` @ 769bfcd · 2026-12-21

## What I ran

| Command | Result |
|---|---|
| `npx vitest run` | 58/58 pass (includes capture-meta.v1 via ajv on main's `contracts/`) |
| `npx tsc --noEmit -p .` | clean |
| `npx wxt build && npx playwright test` | 8/8 pass, 37.8 s. Lossless L/R corr 0.99999999; 4 s region: wav 3999.6 ms vs SW 4004 ms; 440.000 Hz; SPA spans 330/440/550/660 Hz |

I did not re-run the 200 s wrap; I accept bench.md's run.

## Checked and OK

- **Ring wrap and clamped start.** `Ring.read` clamps to `oldest` at read time, and `resolveRegion` takes `r.start` from that same read, so the region can never point before the buffer. `clamped` is set only for a real in mark. buildCaptureMeta guards that the region lies inside the buffer.
- **Contract.** The meta validates against `capture-meta.v1.json` (and the examples). `samplette` is omitted, not null. Multipart parts are `meta` and `audio=buffer.wav`. The sha covers the whole file. Error codes are UPPER_SNAKE.
- **Outbox before upload.** Record and audio are written in one transaction, and the code awaits `oncomplete` before replying (offscreen/main.ts:192). A duplicate re-POST after a stale `uploading` gets 200 `duplicate` from the service, which maps to `done`.
- **SILENT_CAPTURE.** The rule is peak-only over the region (main.ts:152, meta.ts:78). A silent capture gets the red `SIL` badge, a notification with `requireInteraction`, and a red popup line, and it is still uploaded with `peak: 0`. This matches 1038614.
- **Hotkey on an unarmed tab** arms it and marks in (background.ts:171-179).
- **Permissions** are minimal: each one in wxt.config.ts:15 is used, and the host permission is only `127.0.0.1`.
- **Ownership.** The diff touches only `extension/**`, `docs/capture-notes.md` and `.team/features/{F3,S3}`. The S3 files come from the base branch. `scripts/`, `playwright.config.ts`, `vitest.config.ts` and `tsconfig.json` are not in the F3 file list but are extension-local scaffolding, so I don't object.

## Findings

### Major

1. **A failed capture is silent, and the in mark is already gone (R1, R9).** offscreen/main.ts:124-126 clears `inMark` before `capture()`. If `putCapture` throws (for example QuotaExceeded, or the IDB is closed), the offscreen listener only logs. background.ts:131-132 `afterOut` then returns `{ok:false}` with no badge and no notification. The hotkey path (background.ts:276, 283) also only logs.
   - Failure scenario: disk pressure, then ⌥⇧S out. The user sees the badge go back to nothing special, and the sample is lost without notice, although it is still in the ring for 180 s.
   - Fix: on `!r.ok` after an out, set a red `ERR` badge and notify ("capture not saved: … press ⌥⇧S again within N s"). Optionally restore `inMark` when the capture fails.

2. **The outbox can be evicted (R9 "never lost").** Nothing requests persistent storage. There is no `unlimitedStorage` in wxt.config.ts:15 and no `navigator.storage.persist()` call. Chrome may evict best-effort storage under disk pressure, and done records keep a 47.6 MB WAV for 24 h (outbox.ts:36). That is about 4.8 GB after 100 full-ring captures in a day, which makes that pressure more likely.
   - Fix: add `unlimitedStorage` (one permission, justified by R9), or call `persist()` and check the result.
   - Also consider dropping the audio of `done` records once the service has acked them, keeping only the last capture for Download WAV.

3. **The region is offset from what the user heard by the output latency (R2).** The mark frame is `ring.total` when the worklet receives the message (offscreen/main.ts:118, ring-worklet.js:68). The ring holds audio *before* `ctx.destination`, and the user hears it `ctx.outputLatency + baseLatency` later (main.ts:67). Both in and out therefore land late by that amount. That is about 10-40 ms on wired output and 150-250 ms on Bluetooth headphones on macOS.
   - The e2e only checks region **length** against the SW clock and aligns content with a hint (capture.spec.ts:227-266). The **offset** is never measured, so the "± 50 ms" proof does not cover "matches what the user heard".
   - Fix: subtract `round((ctx.outputLatency + ctx.baseLatency) * sr)` from both marks, clamped to `>= oldest`, and record the value in the log or meta.
   - Test: add an e2e that plays a click at a known media time, marks in at that media time, and asserts that the click sits at `in_frame` ± 50 ms.

4. **When the tab-capture track ends, the capture fails without warning (R1).** main.ts:77 only logs a warning. After `ended` the ring keeps writing silence and the badge stays `ON`. A region that spans the end is then partly silent, but its peak is above 0, so it gets no alert. `dropped_quanta` does not catch it either, because an ended source still delivers channels (ring-worklet.js:85).
   - Fix: on `ended`, notify the SW, which disarms with a red badge and a notification ("capture stopped: re-arm with ⌥⇧S").

### Minor

5. **A double press races into a near-zero capture.** main.ts:116-127: two `mark` messages that arrive within one `ask` round trip both see `inMark === undefined` at entry. The second one resumes after the first has set the in mark and becomes an out, which produces a capture of a few ms that gets uploaded. Ignore an out less than about 100 ms after the in, or serialize `mark`.
6. **A 422 is retried forever.** outbox.ts:157-173: `AUDIO_MISMATCH` is retryable by contract, but the bytes never change, so drain re-POSTs a 47 MB body every minute with no cap on attempts. F9 owns retries, so this can be a note for F9. Even so, F3's outbox could add a `max_attempts` field now.
7. **Order after a stale upload.** outbox.ts:129-134: an older record stuck in `uploading` is reset only by `sweep`. Meanwhile `claimNext` uploads newer pending records ahead of it, so the capture order is lost (F9's "in order" criterion).
8. **Stale Samplette metadata.** main.ts:111 updates `samplette` only when a message carries it, and nothing clears it when the armed tab leaves Samplette. A capture taken after navigating to another site still carries the last Samplette block.
9. **Lossless claim vs clipping.** wav.ts:33 clamps |x| > 1. Decoded tab audio can exceed 0 dBFS (AAC overs). Count the clipped samples into `capture_health` (or log them) so the claim is honest.
10. **Arming throws away a live buffer without warning.** Pressing ⌥⇧S on another tab while armed with no in mark (background.ts:173-178), or pressing "Re-arm this tab" in the popup (popup/main.ts:36, 47), discards the 180 s ring with no confirmation. It is documented, but one stray press loses up to 3 minutes. At least log it and show the event in the badge.
11. **The comment and the code disagree on timeline kinds.** meta.ts:43 says "the generic handler accepts any v1 kind", but `isTimelineMessage` only accepts `track` (meta.ts:84). Fix one of them.
12. **The plan is stale.** plan.md says the "last event before buffer start [is] clamped to 0", but the code keeps it absolute (meta.ts:104-107), which is correct per the clarification. Update the plan line so F7 is not misled.
13. **The log loses lines across contexts.** log.ts:24 serializes writes only within one JS context. The SW and the offscreen doc both read-modify-write `chrome.storage.local.log` and can lose each other's lines.
14. **`ctx.state` is not checked at arm.** If the AudioContext starts `suspended`, the ring never advances, and every mark gets the same frame, which gives an "empty region". Assert `running` in `start()`, or call `resume()`.

## Verdict

**CHANGES REQUESTED.** Fix the four majors. 1, 2 and 4 are small. 3 needs a few lines plus one e2e. The minors can go to followups, except 5 and 12, which are cheap.
