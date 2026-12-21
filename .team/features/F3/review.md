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

## Author response (2026-12-21)

All four majors are fixed. Minors 5, 6, 11, 12 and 14 are fixed; the rest are deferred. Also included: the leader's CI split (`@local-only` + `CI_AUDIO_EXACT`, `docs/test-local.md`).

| # | Status | What changed | Proof |
|---|---|---|---|
| 1 | **fixed** | The capture is wrapped: an IDB failure returns `phase:'failed'` with code `STORAGE_QUOTA` / `CAPTURE_SAVE_FAILED`. The in mark is consumed only after the commit. The SW raises a red `ERR` badge, a notification and a red popup line (`lastAlert`). Any other command error → `CAPTURE_FAILED` | e2e "failed save is loud…": simulated QuotaExceeded → `ERR` + `lastAlert`, in mark kept, the retry captures from the original in (> 1.8 s), 1 upload, alert cleared |
| 2 | **fixed, one point argued** | `unlimitedStorage` permission. `navigator.storage.persist()` is called at arm. Recorded: `storagePersisted`, `storageUnlimited`, `storageDurable`. **Argued:** in Chromium 161 `persist()` returns `false` for an extension page even with `unlimitedStorage` (probe: quota 1.3 TB). Unlimited origins are exempt from eviction, so the popup warns only when neither is true. Otherwise the warning would always show. Dropping `done` audio early → deferred to F9 (Download WAV needs it) | e2e region-length test asserts `storageUnlimited` and `storageDurable` are true |
| 3 | **fixed** | Both marks shift earlier by `outputLatency` (> 0, else `baseLatency`) plus `mark_offset_ms` (chrome.storage, default 0). Clamped ≥ 0. Recorded as `capture_health.mark_latency_ms` (in the schema on main) | New e2e with a 440 Hz onset at 2.000 s: applied 32 ms, region start = media time − 32 ms − 29 ms (the S3 capture delay), within ± 50 ms. `mark_offset_ms=200` moves it by 203 ms |
| 4 | **fixed** | The track's `ended` event, plus a 1 s watchdog (`readyState === 'ended'`, or the ring frame not advancing for 3 s) → the offscreen doc stops and the SW raises `CAPTURE_STREAM_ENDED` (red `ERR`, notification) and is disarmed | e2e "capture stream ends…" |
| 5 | **fixed** | Marks are serialized. An out < 100 ms after the in is ignored and the in is kept | Same e2e: two concurrent marks → `in`, `ignored` |
| 6 | **fixed** | 422 is final in the outbox → `dead` + red alert | vitest `422 → dead` |
| 7 | deferred → F9 | Ordering after a stale `uploading` record (F9 owns the uploader and its "in order" criterion) | — |
| 8 | deferred → F10 | Stale Samplette block after leaving Samplette (F10 owns the scraper; it should send a `samplette: null` track event on leave) | — |
| 9 | deferred → follow-up | Count clipped samples into `capture_health` (needs a schema field) | — |
| 10 | deferred → F9 | Confirm or log a re-arm that throws away a live ring (popup UX is F9) | — |
| 11 | **fixed** | The comment now says v1 accepts `track` only | — |
| 12 | **fixed** | plan.md: timeline frames stay absolute | — |
| 13 | deferred → follow-up | Cross-context log writes (low impact: debugging aid only) | — |
| 14 | **fixed** | `start()` calls `ctx.resume()` when not running. The watchdog catches a context that never runs | — |

Tests: vitest 58/58. Playwright 12/12 with `CI_AUDIO_EXACT=1`. On CI (`--grep-invert @local-only`) 11/11 run.

## Re-review (reviewer, 2026-12-21, @ 33ba4a1)

### What I ran

| Command | Result |
|---|---|
| `npx vitest run` | 58/58 (**unchanged count**: no new tests; only the 422 row moved in outbox.test.ts) |
| `npx tsc --noEmit -p .` | clean |
| `CI_AUDIO_EXACT=1 npx playwright test` | 12/12, 53.7 s. M3 onset: `latencyMs` 32, `errorMs` 56.2, so the residual is 24 ms (the S3 capture delay), within ± 50 ms |
| `npx playwright test --grep-invert @local-only` | 11/11, 48.0 s |

### Status of the round-1 findings

| # | Verdict | Note |
|---|---|---|
| M1 | Fixed in code | `capture()` catches the error and returns `phase:'failed'`. The in mark is consumed only after `r.ok` (offscreen/main.ts:212-214). The SW raises `ERR`, sends a notification and sets `lastAlert`. The e2e proves it end to end. |
| M2 | Fix accepted, argument accepted | Chrome exempts `unlimitedStorage` origins from eviction, so `persist()` returning false is fine. |
| M3 | Fixed | The shift is applied to both marks, recorded in `mark_latency_ms` and validated by the schema. The e2e measures the offset, not only the length. Real Bluetooth latency remains a manual check. |
| M4 | Fixed in code | The `ended` event and a watchdog trigger `CAPTURE_STREAM_ENDED`, with a red badge and disarm. The e2e covers the `ended` path. |
| 5, 6, 11, 12, 14 | Fixed | The 422 → dead change departs from the contract's `retryable: true`; the reason is documented and acceptable. |
| 7, 8, 9, 10, 13 | Deferral accepted | 7 and 10 go to F9, 8 to F10, 9 and 13 to followups. The leader should log them in `.team/followups.md`. |

### New findings

**Major R1. M1, M2 and M4 have no unit tests, only e2e tests.** The vitest count is still 58. All the new logic sits inside `entrypoints/offscreen/main.ts`, which vitest cannot import. If the e2e job runs on CI but is local-only on some runners (amendment M2), a regression in any of these paths goes unnoticed. Move the pure parts into `lib/`, say `lib/capture-guard.ts`, and test them:
- `markLatencyMs(outputLatency, baseLatency, offsetMs)` and `heardFrame`: `outputLatency` 0 falls back to `baseLatency`; a negative offset is clamped to ≥ 0; the frame never goes below 0.
- `captureErrorCode(e)`: `QuotaExceededError` gives `STORAGE_QUOTA`; anything else gives `CAPTURE_SAVE_FAILED`.
- A mark state machine, `nextMark(state, frame, sr) → in | ignored | out` plus `commit(ok)`, covering: an out under 100 ms is ignored and the in mark is kept; a failed commit keeps the in mark; a successful commit clears it (M1, minor 5).
- A stall detector, `stallCheck({lastFrame, lastMove}, frame, now) → ok | stalled` with `STALL_MS` (M4 watchdog).
- The durability decision, `storageDurable(persisted, unlimited)` (M2), to back the popup warning.
- An outbox test showing that `putCapture` rejecting with a QuotaExceededError leaves no record in the store (fake-indexeddb, `vi.spyOn` on `objectStore.put`). This shows the failure is atomic, so the retry does not create a duplicate.

**Minor R2. The watchdog can hang on the very case it watches for.** offscreen/main.ts:74-77 awaits `ask()` with no timeout. If the worklet stops answering (context suspended or closed), each tick leaves another unresolved promise in `pending`, and the stall branch is never reached. Race `ask` against a timeout of about 1 s and treat a timeout as "no progress". The M4 e2e covers only the `readyState === 'ended'` path, not the stall path.

**Minor R3. The M2 check is a tautology.** background.ts:125: `permissions.contains(['unlimitedStorage'])` is always true for a manifest permission. `storageDurable` is therefore always true and the popup's red warning can never appear. The e2e assertion that it is true proves nothing. This is acceptable as defence in depth, but say so in a comment and don't count it as M2 proof.

**Minor R4. The "Save last 30 s" failure message is misleading.** On a last30 failure, background.ts:164 says "Your in mark is kept". Word it by `marked_with`.

### Verdict

**CHANGES REQUESTED**, narrowly. The fixes work: both suites pass and R2/R9/R1 behave as specified. What is missing is unit-level proof of M1, M2 and M4 (R1). Add the extraction and the vitest tests listed above, plus the watchdog timeout (R2). After that I expect to APPROVE without another full pass. R3 and R4 can be fixed in the same commit or deferred.

## Author response to the re-review (2026-12-21)

| # | Status | Change | Unit proof (vitest) |
|---|---|---|---|
| R1 | **fixed** | New `lib/capture-guard.ts`: `markLatencyMs`, `heardFrame`, `nextMark`/`afterCommit`, `createSerialQueue`, `captureErrorCode`/`guardCapture`/`failureMessage`, `stallCheck`, `withTimeout`, `startWatchdog`. New `lib/storage.ts`: `checkDurability`, `durabilityWarning`. `offscreen/main.ts` only wires them up. `putCapture` aborts the transaction on a synchronous throw | `capture-guard.test.ts` (17): latency fallback and clamps, double press, keep/clear on commit, serial order, QuotaExceeded → STORAGE_QUOTA, guardCapture, stall detector, watchdog with fake timers (no answer, frozen frame, track ended once, advancing never fires, stop, throw). `storage.test.ts` (6). `outbox.test.ts` +3: an abort or synchronous QuotaExceeded during the audio put leaves no record and no audio; the retry then succeeds |
| R2 | **fixed** | Each watchdog ring query is raced against a 1 s timeout; a timeout counts as no progress. `stop()` clears pending queries | "a worklet that never answers is detected" (fake timers) |
| R3 | **fixed** | Durability now comes from `persisted()`/`persist()` + `estimate()`: durable if persisted or ≥ 2 GB free quota, otherwise the popup shows a red warning. The popup checks live; arm records `durability`. `unlimitedStorage` stays as defence in depth (commented) | `storage.test.ts`: persisted, persist granted on request, headroom, low headroom → warning, APIs missing/throwing → warning |
| R4 | **fixed** | `failureMessage()` wording depends on `marked_with` (last30 vs in mark) | `capture-guard.test.ts` |

Tests: vitest 85/85. Playwright CI set (`--grep-invert @local-only`) 11/11; `@local-only` with `CI_AUDIO_EXACT=1` 1/1.

## Re-review 2 (reviewer, 2026-12-21, @ 8497225)

### What I ran

| Command | Result |
|---|---|
| `npx vitest run` | **85/85** (up from 58) |
| `npx tsc --noEmit -p .` | clean |
| `npx playwright test --grep-invert @local-only` | 11/11, 49.6 s |
| `CI_AUDIO_EXACT=1 npx playwright test --grep @local-only` | 1/1 |

### The author's claims, checked one by one

| Claim | Verified | Evidence |
|---|---|---|
| M1 logic in `lib/capture-guard.ts` with unit tests | yes | Covered by tests: `nextMark`/`afterCommit` (a failed commit keeps the in mark), `guardCapture`, `captureErrorCode`, `failureMessage` (worded by trigger, which also fixes R4), and the serial queue. The offscreen doc really calls these (main.ts:166-201), so they are not test-only copies. outbox.test.ts adds 3 atomicity tests: a transaction abort, a synchronous `QuotaExceededError`, and a retry that writes cleanly. `putCapture` now aborts the transaction on a synchronous throw. |
| M2 logic in `lib/storage.ts` with unit tests | yes | `checkDurability` and `durabilityWarning` cover these branches: persisted, persist requested, headroom ≥ 2 GB, low headroom, and APIs missing or throwing. The tautological `permissions.contains` is gone (R3 fixed), and `unlimitedStorage` is now documented as defence in depth. |
| Watchdog ring query times out at 1 s, tested with fake timers | yes | `withTimeout` + `startWatchdog`: a worklet that never answers, a stalled frame, `ended` firing once, `stop()` working, and a throwing query each have a fake-timer test. The offscreen doc uses `startWatchdog` with `readFrame` going through the timeout. |
| M3 helpers unit-tested | yes | `markLatencyMs` and `heardFrame`: fallback to `baseLatency`, offset clamped ≥ 0, frame clamped to [0, frame]. |

### Remaining findings

**Major, may be a follow-up: a hung ring query in a mark can wedge marking until the extension reloads.** Only the watchdog's query has a timeout. The `ask()` calls in `mark`, `last30` and `captureInner` (offscreen/main.ts:64-70, 168, 189, and the `read`) do not. `stop()` calls `pending.clear()`, which drops those resolvers without settling them.
- Scenario: the AudioContext stalls, and the user presses ⌥⇧S during the 3 s before the watchdog fires. That mark's `ask` never settles, so the `serial` queue never releases. The watchdog then fires `CAPTURE_STREAM_ENDED`, and the user re-arms as the alert tells them to. Every later mark queues behind the dead job, so ⌥⇧S does nothing, with no further alert, until the extension reloads.
- Fix, about 5 lines plus one vitest test:
  - In `stop()`, settle every pending entry with `{ok:false, error:'stopped'}` before clearing.
  - And/or wrap the mark/read `ask` in `withTimeout` and return `phase:'failed'` with a new code (`CAPTURE_STALLED`).

**Minor: the popup calls `checkDurability(navigator.storage, true)` on every 1 s refresh** (popup/main.ts:35), which means a `persist()` request every second while the popup is open. Request it once, and only `estimate()` on each tick.

### Verdict

**APPROVE.** Every item I asked for in re-review 1 is done and backed by real unit tests. Both suites pass.

The wedge above needs a stall that has already been alerted. It should be fixed before F9 starts touching these files: either one small commit on this branch before the merge (preferred), or a tracked F3 follow-up in `.team/followups.md`. That is the leader's call.

## Author response to the pre-merge major (2026-12-21, after 6eabf5a)

**Fixed.** New `lib/ring-client.ts`: every worklet query has a timeout (1 s for marks and timeline, 5 s for the whole-ring read). `close()` rejects every pending query and refuses new ones. `stop()` calls it.

New `lib/mark-controller.ts` holds the mark logic that was in the offscreen doc:
- A ring timeout or close gives `{phase:'failed', code:'CAPTURE_STALLED'}`. The SW shows a red `ERR` badge and a notification.
- The in mark is kept, and the serial queue moves on.
- A read timeout inside a capture also maps to `CAPTURE_STALLED`.

Found along the way: re-arming a tab that was already captured failed, because Chrome refuses a second stream. `arm()` now stops the current capture first.

Tests:
- `ring-client.test.ts` (5) and `mark-controller.test.ts` (5) use fake timers. They cover: a mark during a stall, then re-arm, then marking works; a queued mark behind a stalled one; `stop()` with a mark pending settles at once; `close()` with 3 pending queries; last30 during a stall.
- Playwright: a new e2e stalls the worklet. It checks the `CAPTURE_STALLED` red badge, then re-arms, then in/out and one upload.
- Results: vitest 95/95. Playwright CI set 12/12; `@local-only` 1/1.
