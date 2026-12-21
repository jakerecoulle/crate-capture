# F3b review (R1: silent capture, CAPTURE_NO_INPUT, disarm fix)

Reviewer: peer developer. Branch `team/f3b-silent-capture` @ cc71c99 (PR #108).

## What I ran

| Check | Result |
|---|---|
| `npx vitest run` | 359 passed, 2 skipped |
| `npx tsc --noEmit` | clean |
| `npx wxt build` | ok, 82.5 kB |
| `npx playwright test tests/e2e/capture.spec.ts -g "F3b\|digital silence"` (throwaway `mkdtemp` profiles; the user's Chrome profile was not touched) | 1st run: **1 failed / 5 passed**; then 3/3 and 12/12 passed |

The failure on the first run was at `tests/e2e/capture.spec.ts:627`: `expect(pop.message).toMatch(/armed tab is playing/)`. It is flaky. See S2.

## Focus checklist

| # | Ask | Verdict |
|---|---|---|
| 1 | CAPTURE_NO_INPUT within ~3 s, on popup + badge, before marking; not on a quiet intro | Mostly met: 3 s of exact zeros, 0.5 s poll, `raise()` renders the badge, popup red line. Quiet music is safe because only exact `0` counts as silence (`ring-worklet.js` `InputMeter.feed`), and silence only goes red if Chrome reports a tab as audible. **But EMPTY_INPUT latches (B2).** |
| 2 | An uncapturable tab never silently disarms a good tab | Met for `getMediaStreamId` failures. A failure in offscreen `start()` still disarms the good tab, and the message hides that (S1). |
| 3 | Popup shows which tab is armed (title or host) | **Not met (B1).** |
| 4 | emptyQuanta + track state in capture_health and the schema | Met (`capture_health.input`, `contracts/schemas/capture-meta.v1.json:65-81`). |
| 5 | CAPTURE_NO_INPUT in F5 REASONS + docs/confidence.md | Met (`service/src/crate_capture/scoring/rules.py:152`, `docs/confidence.md:162`, rules-table test). |

## Blocking

**B1. The popup does not say which tab is armed.** At `extension/entrypoints/popup/main.ts:39` it still only shows `Armed (this tab)` or `Armed (another tab)`. The suspected root cause is the wrong tab being armed, and this line does not let the user see that.
- Failure scenario: the user has two samplette.io tabs, or a YouTube tab and a samplette tab. They arm the stale one and open the popup from the tab that plays. They see "Armed (another tab)" with no clue which one it is.
- If no tab is audible at that moment, CAPTURE_NO_INPUT stays quiet by design, so nothing in the UI tells them about the mistake.
- Fix: store `tab.title` and the URL host at arm, since `arm()` already calls `chrome.tabs.get` (`background.ts:~276`). Return them in `status()` and render `Armed: <host> — <title>` (escaped, truncated). Add a popup-view unit test and an e2e assertion.

**B2. EMPTY_INPUT latches for the whole arm session and turns good captures red.** At `extension/lib/input-guard.ts:54-56`, `since = emptyQuanta - baseEmpty` is cumulative, so after a single empty quantum `reason` stays `EMPTY_INPUT` until re-arm, even when the audio is back.
- Failure scenario: the source briefly delivers no channels (track mute/unmute, or a page navigation in the tab), then audio resumes.
  - The popup stays red and the CAPTURE_NO_INPUT notification never clears.
  - That contradicts `docs/capture-notes.md:47` ("cleared when audio arrives").
  - Every later capture of that arm carries `reason: EMPTY_INPUT`. `service/src/crate_capture/store/captures.py:115-116` then adds red `CAPTURE_NO_INPUT` to a capture with real audio. `service/tests/unit/api/test_review_fixes.py` asserts exactly that, with `peak 0.4` → `["CAPTURE_NO_INPUT"]`.
- Missing test: the e2e `EMPTY_INPUT` case (`capture.spec.ts:638`) never calls `restore`, which is why this was not seen.
- Fix:
  - Judge EMPTY_INPUT on *recent* empty quanta: the delta since the previous poll in the monitor, or a `recentEmpty` window kept by `InputMeter`.
  - Keep the cumulative count only as a diagnostic.
  - At ingest, raise CAPTURE_NO_INPUT for EMPTY_INPUT only when the marked region was affected, or simply when `peak == 0`.
  - Add an e2e `empty` → `restore` → alert cleared, and a unit test for it.

## Should fix

**S1. An arm that fails after the stream id still disarms the good tab, and the message hides it.** At `extension/entrypoints/offscreen/main.ts:111`, `start()` calls `stop()` before `getUserMedia`, `addModule`, and the 5 s `CAPTURE_NOT_RUNNING` wait. If any of these fails for the new tab, the previously armed tab is gone.
- `background.ts:372` then just drops the "still armed" sentence, so the user is not told the good tab was disarmed. That is a quiet disarm in practice.
- Fix: when `still?.armed` is false, say "The previously armed tab was disarmed: re-arm it." Better, build the new graph before stopping the old one.
- `failNextArm` only exercises the `getMediaStreamId` path, so this path has no test.

**S2. The silent-input e2e is flaky (1 failure in ~8 runs here).** At `capture.spec.ts:627`, the message depends on whether `chrome.tabs.query({audible:true})` already lists the armed tab. Chrome's audible flag lags, so the first report can go to the "another tab" branch, or to no alert at all.
- Fix: assert `code === 'CAPTURE_NO_INPUT'` and poll until the message matches, or accept either message.
- Product side: once the armed tab becomes audible, re-raise with the more accurate message. Check that `A.raise` updates the message of an alert that is already active.

**S3. No quiet-intro test.** Focus point 1 asks for a test that quiet music does not fire.
- Add a unit test: `InputMeter` fed 5 s at about -90 dBFS (e.g. `1e-5`, or a dithered signal) → `silentFrames == 0`, so `no_input` is false.
- Add an e2e: a low-level tone on the armed tab and no CAPTURE_NO_INPUT after 4 s.

**S4. A paused sample plus music in another tab gives a red alert.** When the sample in the armed tab is paused and any other tab plays (Spotify, a YouTube tab), `noInputAlert` (`input-guard.ts:96`) raises a red alert and a notification every time. This is defensible for R1, but it will be noisy for a crate-digger with background music.
- Fix: at least document it in `checklist-chrome-capture.md`, or only raise for "another tab" when `sound_s == 0` since arming. Once the armed tab has played, the user picked the right tab.

## Nits

- `background.ts:23-25`: the `import` sits after the `const` declarations. Move it up with the other imports.
- `input-guard.ts:84`: the `Pick<>` lists `silent_s` etc. Passing `InputHealth` is simpler.
- `inputHtml` (`popup/view.ts`): the 0.5 s threshold for "receiving audio" is a magic number. Name it next to `NO_INPUT_AFTER_MS`.

## Verdict

**CHANGES REQUESTED**: B1 (armed tab identity in the popup) and B2 (EMPTY_INPUT latch / false red at ingest). S1 should land with them, since it is the same "never silently disarm" promise.

## Author response (round 1)

| Item | Status | Change |
|---|---|---|
| B1 armed tab identity | fixed | `tabs` permission; `status().tab = {title, url, label}`; popup top line `Armed: "<title>" (<host>)` / `● Recording: … m:ss` / `Not armed`, `(not this tab)` when relevant; every CAPTURE_NO_INPUT / CAPTURE_FAILED message names the tabs (`tabLabel`). Unit (statusHtml, tabLabel) + e2e (`status.tab.label`, popup `#status` text). |
| B2 EMPTY_INPUT latch | fixed | `inputHealth` judges the CURRENT run only: no_input iff the zero/empty run >= 3 s; EMPTY_INPUT iff that run is empty now. Cumulative empty quanta are diagnostics only. Ingest: CAPTURE_NO_INPUT iff region peak == 0 AND input.no_input at mark out (peak 0.4 + EMPTY_INPUT → no reason). Unit: single empty block stays green, 3 s empty red, audio clears. e2e: empty → not red at 1.5 s → red → restore → cleared → clean capture with `input.no_input false`. |
| S1 disarm after stream id | fixed | offscreen `start()` opens the new stream (getUserMedia) before `stop()`; `arm()` failure reports `previous`: "<tab> is still armed" or "The previously armed tab <tab> was disarmed: re-arm it". e2e asserts "is still armed". |
| S2 flaky :627 | fixed (race found) | Two races: Chrome's `audible` flag lags the first report, and the test read `lastAlert`, which mirrors the newest condition of ANY code. The offscreen re-reports every 2 s and `A.raise` updates the message; the test now reads `alerts.CAPTURE_NO_INPUT` and waits for the precise message. 8x repeat run recorded in bench.md. |
| S3 quiet intro | fixed (unit) | InputMeter fed 5 s at 1e-5 → silentFrames 0, no_input false. |
| S4 paused sample + music elsewhere | fixed | "another tab" alert only when the armed tab has had no sound since arming. Unit test. |
| Nits | fixed | import moved up; `noInputAlert` takes `InputHealth`; `RECEIVING_MAX_SILENT_S`. |

Leader/user additions in the same push: popup status line (Recording / Armed / Not armed with elapsed time), red `REC` badge while marking (errors still win), stale SILENT_CAPTURE shown as grey history once audio is coming in again (no SIL badge), mark shortcut `MacCtrl+Shift+S` (⌃⇧S) on Mac / `Ctrl+Shift+S` elsewhere, messages use the user's actual shortcut (`chrome.commands.getAll`), checklist updated.

Leader item (CI badge "?" after CAPTURE_STREAM_ENDED): race found. `raise()` stored the condition, then awaited the desktop notification, and only then rendered the badge; until the notification resolved, the badge kept the previous lower state ("?" with the test stub service). Fixed: render before notifying. e2e (muted, no sound) with a 3 s notification hook: before the fix ERR after 2992 ms (fails `< 1000`), after the fix immediate, and it stays ERR over 20 forced re-renders.

## Re-review (round 2) @ d904f3a

Ran: vitest 368 passed / 2 skipped; tsc clean; `wxt build` ok. Audio e2e was **not** run locally, because it plays sound on the user's Mac. CI run 50875277358 at d904f3a: capture-e2e passed 30, skipped 4. All 5 F3b e2e tests passed, including EMPTY_INPUT → recover → cleared, and "⌃⇧S on an uncapturable tab keeps the armed tab".

| Round-1 item | Check |
|---|---|
| B1 tab identity | Fixed. `statusHtml` shows `Armed: "<title>" (host)`, plus `(not this tab)` when relevant (`popup/view.ts:357-370`). |
| B2 latch | Fixed. EMPTY_INPUT is now judged on the current run only (`input-guard.ts:58`). At ingest (`captures.py:585`), CAPTURE_NO_INPUT needs peak 0 and `no_input`. |
| S1 | Fixed. `getUserMedia` runs before `stop()` (`offscreen/main.ts:111-116`), and `previous` tells the user whether the old tab is still armed or was disarmed. |
| S2–S4, nits | Fixed and tested. |

### Attack 1: can a red be hidden or overwritten?
- The badge: ERR/SIL (level 1) still wins over REC (level 3) (`badge.ts:63-77`). The badge is now rendered before the notification is awaited (`background.ts:200-205`), so the old "?" race is gone. OK.
- `markSilentStale` (`background.ts:~428`) only greys out the SIL in `lastCapture`, and only after a report of real non-zero input. The alert set is untouched. OK.
- **Should fix (R2-S1):** the big red `● Recording: … 0:42` banner (`view.ts:366-368`) ignores input health.
  - Failure scenario: CAPTURE_NO_INPUT is active while an in mark is set. The most prominent line in the popup says "Recording" with a running timer, and the red alert sits below it.
  - A non-engineer reads "Recording" and trusts it. Nothing is hidden (ERR badge, notification, alert row), but the top line contradicts them.
  - Fix: pass `st.input?.no_input` / the active alert into `statusHtml` and render `● Recording — NO AUDIO (see below)`.

### Attack 2: can quiet music false-trigger EMPTY_INPUT?
- No. EMPTY_INPUT needs ≥ 3 s of current run with zero input channels. Any non-zero sample, even 1e-5, resets the run (unit test at `input-guard.test.ts:74`).
- A digital-zero intro has channels, so it is SILENT. That is red only if Chrome reports a tab as audible, and with the S4 rule, "another tab" only counts if the armed tab has never sounded.
- Residual risk: it is unverified whether real Chrome gives zero channels for an idle captured tab. If it does, a paused sample right after arming goes red under EMPTY_INPUT whatever is playing. CI Chromium shows channels ("nothing playing anywhere → no alert" passes). Worth one look in the user's checklist run.

### Attack 3: is the popup clear to a non-engineer?
- The three states (Not armed / Armed: tab / ● Recording + timer) read well. "press X again to save" is good.
- **Should fix (R2-S2):** the popup falls back to showing `⌃⇧S` when no shortcut is bound (`popup/main.ts:289-296`, `if (k)` keeps the default).
  - `suggested_key` only applies on a fresh install. The user's existing install keeps their old or empty binding (they could not set ⌥ before).
  - So the popup tells them to press a key that does nothing, which is the exact complaint "the hot keys seem to not be working".
  - Fix: when `shortcut` is empty, show "No shortcut set: set one at chrome://extensions/shortcuts" in the status line. The background `hotkey()` already avoids the false key.
- **Nit:** REC uses the same red as ERR, so red no longer only means "problem". The text differs, but consider an orange or dark-red REC.
- **Nit:** the `Input:` diagnostics line still says "empty blocks / track live", which is engineer vocabulary. Collapse it into a `<details>` once healthy.
- **Nit:** the new `tabs` permission adds Chrome's "Read your browsing history" warning. That is fine for an unpacked extension, but mention it in the checklist so it does not alarm the user.

### Verdict (round 2)

**APPROVE.** All round-1 blockers are fixed and covered by CI e2e. R2-S1 and R2-S2 are user-facing clarity issues that bear directly on the user's two complaints. Land them in this PR if cheap, otherwise as an immediate follow-up.

## Author response (re-review should-fixes)

1. Fixed: the status banner shows "⚠ No sound reaching the recorder" (amber) when the input is dead (`no_input`) or nothing has been heard since arming (`sound_s == 0`), whether armed or in a mark. "● Recording" shows only once audio flows. Unit test: `popup-view.test.ts` "re-review should-fixes 1".
2. Fixed: the popup reads the `mark` shortcut from `chrome.commands.getAll()` on every refresh and shows exactly that. With none bound it shows "No shortcut set: click here to set one", which opens chrome://extensions/shortcuts in a tab; no key is shown anywhere. The badge tooltip no longer names a key. Unit test: "re-review should-fixes 2".
