# Review: v2-extension (PR #129, branch `team/v2-extension`, closes #124, review ticket #130)

Reviewer: peer dev (read-only). Reviewed at 064c03b against `contracts/drop-v2.md` (origin/team/v2-device), `draft-pragmatist.md` §1–§5, §7 A1–A4, §8, `mockups.html` and `implementation.md` D4–D6, D10.

## What I ran
| Suite | Result |
|---|---|
| `npx vitest run` | 13 files, 142/142 pass |
| `npm run e2e` (wxt build + Playwright) | 27 pass, 1 skipped (bench), 44.5 s |

The Playwright run uses a temp profile (`mkdtempSync`, drop.spec.ts:71) and `--mute-audio` (:75). The tone goes to the worklet only (offscreen/main.ts:228–253). Nothing was audible, and the user's profile was not touched. Good.

The core path is solid: outbox-first (offscreen/main.ts:213), compare-and-set transitions, the late-result guard (background.ts:83–91), the GET 202 progress watcher, 20 s timeout → poll → one re-POST on 404, X-Drop-At only when playing, the exact §4 copy and a real WAV check (24-bit, 440 Hz). The findings below are mostly about R1 and the contract tables.

## Blocker

**B1. Takes that never reached Live are deleted after 24 h. R1 says the outbox never loses a take.**
- background.ts:228–229 marks every `retry:false` error as `final`, and drops.ts:133 sweeps `final` drops (record and audio) after 24 h.
- `retry:false` covers codes where no clip was placed: `CLIP_CREATE_FAILED`, `TRACKS_CHANGED`, `BAD_REQUEST`, `FORBIDDEN`, `TOO_LARGE`, `BAD_AUDIO`, `STREAM_ENDED`, `AUDIO_MISSING`.
- Scenario: the user's `config.json` allow-list has a stale extension id. Every POST returns 403 FORBIDDEN → `final`. The user clicks OK, and the next day all of that session's takes are gone.
- Fix: sweep only drops where the clip IS in Live (`placed`, plus `landed` DUPLICATE/WARP_STUCK). Keep every other drop until the user saves or discards it.

**B2. A `failed` (retryable) take is stranded with no way back.**
- record() calls `setCurrent(undefined)` (background.ts:158). After that, the failed take is no longer on screen.
- "Drop in" lists only `waiting` (background.ts:244). The badge and the `waiting` count also count only `waiting` (background.ts:101, 260).
- resume() re-sends only `sending` (background.ts:251).
- Scenario: a take fails with LIVE_BUSY. The user ignores it and records again. The first take now sits in `failed` forever. Nothing shows it exists, and no button reaches it. That is a silent failure.
- Fix: count `failed` in the waiting/Drop-in list (or show "N need Retry"), and include it in the badge.

## Major

**M1. Contract retry semantics are wrong for `CLIP_CREATE_FAILED`.**
- messages.ts:58 sets `retry:false`. The contract fix is "delete it, then Retry", and the Retry storage ruling says the device reuses its flagged track on retry. So Retry is the designed recovery.
- Today the take goes `final` with no Retry button, and per B1 it is deleted after 24 h.
- Fix: `retry:true`.

**M2. The R1 "copy plus a fix" rule is not met; the device's `fix` is thrown away.**
- `errorCopy` returns `fix:''` for DISK, SILENT, BAD_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, TOO_LONG, BAD_AUDIO and LIVE_ERROR (messages.ts:47–77).
- The contract gives a fix for each: SILENT "Check the tab is playing, then record again.", DISK "Free some disk space, then Retry.", TOO_LARGE/TOO_LONG "Record a shorter clip.", and so on.
- popup-state.ts:117 never reads `error.fix`, and the unknown-code default (messages.ts:82) drops it too.
- The mockups' error card always has the fix line ("Your take is safe. Retry sends it again.").
- Several `say` strings differ from the contract messages: BAD_REQUEST, FORBIDDEN (also missing its final period), NOT_FOUND, TOO_LARGE and LIVE_ERROR.
- Fix: use the contract's message and fix per code (keeping the §5 phrasings where §5 is stricter), and fall back to `body.fix` when the local fix is empty.

**M3. The e2e error tests can't catch M1 or M2.**
- drop.spec.ts:266 compares the screen to `errorCopy(code)`, the same function under test, so wrong copy still passes.
- The fake device always sends `fix:''` (fake_device.mjs:44, drop.spec.ts:264), so the fix path never runs.
- Fix: assert against literal strings from the contract table, and send real `fix` values.

**M4. Memory: a 310 s Float32 ring (109–119 MB) is held for as long as the tab stays armed.**
- The ring is set up at offscreen/main.ts:19 and :81. After Stop nothing disarms the tab (background.ts:164–168), so the memory stays allocated until the tab closes.
- Stopping a 5:00 take adds a second full Float32 copy (`read`, :196) plus the WAV (:197). Peak is roughly 300 MB at 48 kHz.
- v2 has explicit Record/Stop, and pre-roll is not in the spec (§2, §4, D6), so an always-on ring buys nothing.
- Fix: buffer from Record only (append quanta into chunks inside the worklet; cost scales with the take, 0 MB when idle). Store as Int16/24-bit if you keep a ring. Disarm after Stop or after an idle timeout.
- Also record the RSS while idle-armed and at stop in bench.md.

**M5. `FORBIDDEN` on `/v2/status` shows "Live isn't listening. Open Live and add Crate Capture…"**
- drop-client.ts:97 maps any non-404 status to `OFFLINE`.
- Scenario: the allow-list excludes this extension, or Host is wrong. The user is told to open Live, which is already open, and loops forever.
- Fix: map 403 to its own state with the FORBIDDEN copy and fix.

**M6. A manifest `key` is still shipped (wxt.config.ts:12), and the comment at :4 says "the device only accepts that Origin".**
- The leader's Host/Origin ruling says "no manifest key": any `chrome-extension://<32 a-p>` is accepted. The user has said they don't want key-shaped strings in the repo.
- The only remaining user is the test constant (drop.spec.ts:17).
- Fix: remove `key`, read EXT_ID from `sw.url()` in the spec, and fix the comment.

## Minor

- **m1.** WARP_STUCK as HTTP 500 drops the body (`track_number`, `track_name`, `bar`). drop-client.ts:133 returns `landed` with no `result`, so the record loses where the clip is. Pass `result: body`.
- **m2.** For an arm or capture failure the screen offers a Retry that does nothing, and a Save WAV that fails:
  - `setFailure` sets `id:''` (background.ts:182), and the default `errorCopy` sets `retry:true` (messages.ts:82).
  - `retry()` then returns `{ok:false}` (background.ts:302), and Save WAV gets "no take".
  - Give CAPTURE_FAILED its own copy ("…click Record to try again"), and show OK only.
- **m3.** `COPY.placed(r.track_number ?? 0, …)` (popup-state.ts:108) can say "On track 0". Show the name only when the track number is missing.
- **m4.** DUPLICATE renders as a red error with the "!" badge (popup-state.ts:116–129, background.ts:106), but the clip is safely in Live. Use the landed/amber look.
- **m5.** On the first Record, arming (including `waitForRing`, up to 5 s) happens before the in-mark (background.ts:148, 156), so the head of the take is lost. e2e always arms first (drop.spec.ts:241), so this path isn't measured. Bench the first-press latency.
- **m6.** A4 leftovers:
  - `inputHealth`, `shouldReport` and `noInputAlert` (lib/input-guard.ts:56–108) are now used only by tests. The PR even adds a test for them.
  - lib/mark.ts:47 still talks about `last-30`.
  - The v1 IndexedDB outbox is "left untouched", but nothing surfaces unsent v1 takes. Either add a one-line note in SETUP or export them.
- **m7.** `deliver()` ignores the result of the `sending` transition (background.ts:206). If the transition loses a race, it still POSTs.

## Nits
- `LiveStatus.live.record_mode` (drop-client.ts:20) is not in the contract.
- The mockups have "Device isn't in this set" as a separate state from "Live isn't open". That can't be told apart from a refused connection, which is fine, but add a sentence to the plan so the designer knows.

## Verdict: **CHANGES**
2 blockers, 6 major, 7 minor, 2 nits. B1, B2, M1 and M2 are the R1 / contract items. M4 is a small, contained change that I recommend making now.

---

## Author response (Dev A, round 2)

| # | Status | What changed |
|---|---|---|
| B1 | fixed | `sweep()` now deletes only `placed` takes, which are in Live (DUPLICATE and WARP_STUCK are stored as placed too). `waiting`, `failed` and `final` are never auto-deleted. A take that can't be re-sent gets **Save WAV / Discard**. After a new take, "N takes didn't reach Live · Review" brings it back. `discardDrop` runs only on the user's click. Unit test plus e2e "B1". |
| B2 | fixed | `failed` takes count in "N clips waiting · Drop in", in the badge and in `dropIn()`. e2e "B2": a LIVE_BUSY take, then a new take, then Drop in sends the first one. |
| M1 | fixed | `CLIP_CREATE_FAILED` now has `retry:true` and uses the contract fix. |
| M2 | fixed | Every code carries the contract fix. When the local fix is empty, the popup shows the device's `fix`. §5's one-line copies (LIVE_BUSY, WARP_STUCK, TRACKS_CHANGED, DUPLICATE) are marked `fixInSay` so the fix doesn't appear twice. FORBIDDEN gains its period. BAD_REQUEST, NOT_FOUND, BAD_AUDIO, LIVE_ERROR and TOO_LONG follow the contract wording. |
| M3 | fixed | The e2e and unit tables now hold literal strings (say + sub). Nothing is imported from `messages.ts` any more, and the fake device sends the real contract `fix`. |
| M4 | fixed | The always-on ring is gone. The worklet buffers a `Take` from Record to Stop only, as interleaved Int16 in 1 s chunks: 0 MB idle, 57.6 MB for 5:00 at 48 kHz. The chunks transfer to the offscreen doc without a copy, and the WAV is a Blob of header plus chunks, so there is no second copy either. WAV takes are now 16-bit (leader ruling). |
| M5 | fixed | A 403 on `/v2/status` gives the `forbidden` state with the FORBIDDEN copy. e2e "M5". |
| M6 | fixed | The manifest `key` is removed. The e2e computes the unpacked id from the build path (`tests/e2e/ext-id.ts`) and checks it against the worker URL. The CI manifest check now fails if a key is present. |
| m1 | fixed | WARP_STUCK keeps the body (track_number, track_name, bar) as its `result`. |
| m2 | fixed | `CAPTURE_FAILED` and `STREAM_ENDED` are `noTake`: they show OK only, with "Click Record to try again." |
| m3 | fixed | With no track number the popup says "On a new track “name”", never "track 0". |
| m4 | fixed | DUPLICATE and WARP_STUCK use the amber look with the normal LED. |
| m5 | fixed | On the first press the offscreen doc starts the take as soon as the worklet exists, before the real-time ring check. |
| m6 | fixed / follow-up | input-guard is trimmed to `tabLabel`. `mark.ts` no longer mentions last-30, and `mark-controller`, `resolveRegion` and `failureMessage` are removed. Surfacing unsent v1 takes is a follow-up. |
| m7 | fixed | `deliver()` sends only if it wins the `sending` compare-and-set. |
| nits | fixed | `record_mode` is removed. The plan notes that "device not in set" and "Live closed" share one state. |
| leader | done | Added one e2e against Dev B's real device (server + ingest + lom.js on FakeLive), found via `CC_DEVICE_DIR` or `../device`. It passes against origin/team/v2-device. |
| found while fixing | fixed | A status check could finish late and overwrite a newer one. A sequence number now keeps only the latest. |
