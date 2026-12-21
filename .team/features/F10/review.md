# F10 review (R1 focus): Samplette scraper + track timeline

Reviewer: F10 peer, 2026-12-21. Branch `team/f10-scraper` (b53067d), draft PR #93.

**Verdict: CHANGES REQUESTED.** There are 4 blocking findings. All four are R1 problems: wrong metadata or a false track boundary, with no warning.

## What I ran
- `npx vitest run`: 17 files, 243 passed, 2 skipped. `npx tsc --noEmit`: exit 0.
- I ran probe tests from the scratchpad. They are not committed and use the branch's own `scrape`/`TrackWatcher`. Their results are quoted below as P1 to P5.

## What is good
- No sinks. Only `textContent` is read; there is no `innerHTML`, `eval`, `fetch`, XHR or beacon in `lib/scrape.ts`, `lib/selectors.ts` or `entrypoints/samplette.content.ts`. The p8-hostile fixture covers markup-as-text.
- Origin and frame scope match the ruling: `samplette.content.ts:12-13` (`samplette.io` and `*.samplette.io`, `allFrames: false`). `host_permissions` is unchanged.
- Privacy: data leaves the script only through `chrome.runtime.sendMessage` and `chrome.storage.local` (`samplette.content.ts:33,45`). `page_url` drops the query and hash (`scrape.ts:112-118`).
- Every fixture and every test that uses them is marked SYNTHETIC (fixture comments, README, test headers), as the ruling requires.
- The parsers are strict and R1-safe: bare `D`, `DM`, Camelot, ranges and `~85` all give null.

## Blocking

**B1: Same YouTube id with a different title/artist is treated as a refresh, so the next sample's metadata is attached to the previous track with no boundary.** `scrape.ts:432-441` (and `refresh` at 476-484). The test `watcher.test.ts:111` (T08) asserts this behaviour.
- Failure: Samplette reuses one embed and changes the video with the YouTube IFrame API (`loadVideoById`). This is common, and the iframe `src` does not change. Alternatively, it renders the new title before it swaps the `src`.
- Probe P3: title/artist go from A/AA to B/BB under the same `src`. The watcher sends 2 messages, both with event `{youtube_id: A, title: A}`, and the second block is `{youtube_id: A, title: B}`. No boundary reaches F7. The capture of B is labelled with A's id and B's text. Its key/tempo come from whatever the dialog shows. There are no warnings.
- Fix (R1-safer): if the title or the artist changes under the same id, treat it as a new track, or emit a new boundary with `youtube_id: null` plus `meta_inconsistent`. Keep the plain refresh only for an exact title match (dialog opened later, id upgrade). Count these cases in `observations` (the plan's `idChangesWithSameTitle` was dropped). This also answers whether Samplette swaps videos without reloading the iframe, which is input to F21.

**B2: The YouTube id falls back to the whole document, so a sidebar or "next up" link becomes the current track's id.** `scrape.ts:268` (`first(scope, …) ?? first(doc, …)`) together with the `a[href*="youtube.com/watch"]` / `youtu.be` fallbacks at `selectors.ts:39`.
- Failure: Probe P1. The player is still loading (no iframe yet) and an `<aside>` holds a YouTube link. The result is `youtube_id = ZZZZZZZZZZZ` from the sidebar, with source `fallback`. The watcher then sends a track with the wrong id and B's title.
- When the real iframe arrives, the id changes again, so there is a second, false boundary. That new track's `prevTitle` is B, so R02 (`scrape.ts:490`) fires and nulls title, artist, year, key and tempo for the real track. The result is two wrong outputs: a false split for F7 and lost metadata.
- Fix: search only within the player scope. If there is no player scope, use the document only for `iframe` embeds, never for `<a>` links.

**B3: On a page with no player, an `h1`/`h2` heading becomes a "track", so navigating away creates a false boundary instead of the "left" message.** `selectors.ts:33-34` (player fallback `main`, title fallback `h1, h2`), `scrape.ts:218-232`, `identityOf` at `scrape.ts:376-379`, and `leaving` at `scrape.ts:444`, which requires `!id`.
- Failure: Probe P2. `/search` with `<main><h1>Search results</h1>` gives `title: "Search results"` and `playerPresent: false`. Its identity is `t:Search results|`, so the watcher emits a new track, not `emitLeft`. The audio of track A often keeps playing, so F7 gets a boundary where the audio has no change, and the capture's samplette block says "Search results".
- Fix: return `identityOf` → null when `!playerPresent`, so `leaving` applies. Accept fallback titles only inside a primary player match. Add a fixture for a non-player page that has a heading. p7 has no heading, which is why the bug did not show.

**B4: The retry can reorder track messages, and the stale one wins.** `samplette.content.ts:29-41` (an independent `async send` for each message, with a 200 ms retry) and line 51 (`void send(m)`). In F3, the offscreen document keeps the latest block (`offscreen/main.ts:186`, `samplette = m.samplette`) and stamps the frame when the message arrives.
- Failure: B's message is rejected on the first try (SW waking, `Receiving end does not exist`). C's message is sent 150 ms later and succeeds. B's retry lands after it. The timeline after sorting is A, C, B, so B's boundary is stamped about 200 ms late, after C. The capture's samplette block is B's while C is playing. The retry also delays every retried boundary by at least 200 ms, which goes past the 250 ms F7 window (test plan T09).
- Fix: put sends on one promise chain so they stay in order. On retry, drop a message once a newer one is queued (only the newest block matters, and its stamp would be wrong anyway). Add a unit test with a `send` that rejects once.

## Should fix
- **S1: Truncation and Unicode controls.** `scrape.ts:28` slices at 500 UTF-16 units and can leave a lone high surrogate (P4: char 499 = `d83d`). The JSON is then not valid UTF-8 for Python or SQLite. Slice by code point instead (`Array.from(t).slice(0, 500)`). `scrape.ts:25` does not strip the bidi controls U+202A-202E and U+2066-2069 (P4b keeps U+202E). These names end up as Live track names. Strip them and U+FEFF.
- **S2: Any `[role="dialog"]` counts as the Metadata dialog.** `selectors.ts:41`. A cookie or login modal hides `key_tempo_not_loaded` (`scrape.ts:282-287`) and gets label-scanned for "Key". Require the dialog to contain a key/tempo field or label before using it.
- **S3: Timing constants and their docs do not match.** The defaults are 50/100 ms (`scrape.ts:398-399`), but the plan says 100/150. The comment at `scrape.ts:336` says "quiet time", but the code is a leading-edge delay, not a trailing debounce. Plan G9 ("only ids current >= 100 ms") does not hold, because any id present at the confirm scrape is emitted. Make the plan and the code agree. Because of B4, record the cold-SW relay lag as a known gap against the 250 ms guard.
- **S4: Orphaned script is silent.** `samplette.content.ts:36`. Test plan R09 asks that the user be warned on the next capture. Right now the script stops quietly, and the capture then has no metadata at all. If the warning needs an F3 change, at least log it and record it as a follow-up.
- **S5: `page_url` is not length-capped.** `scrape.ts:115`. A long SPA path goes through unbounded. Cap it, for example at 2,048 characters.

## Nits
- `package.json`: `@types/jsdom ^30` is paired with `jsdom ^29`, so the type major is ahead of the runtime. Pin them to matching majors. The change is additive and dev-only, but `package.json` and the lock (+534 lines) belong to F3. The leader or F3 should acknowledge it before merge, as the plan flags.
- `samplette.content.ts:17`: the window flag lives in the isolated world. Check that it really stops double observers after an extension reload (T13 is unit-tested only).
- On a new track, the R02 warning filter (`scrape.ts:494`) also drops `no_year`, but year is nulled without a replacement warning. `meta_inconsistent` covers it, so this is fine; just document it.

## Confidence rule
F10 only produces labels. Nothing here feeds a confidence level directly, and the R02/R03 nulling is on the safe side. B1-B3, however, produce *confident-looking wrong* metadata with empty `warnings`. Downstream, F7's META_RESOLVED (M4) can then use a wrong tempo to pick between estimators, capped at yellow. Fixing B1-B3 keeps the "metadata never raises confidence" rule true in practice.

## Author response (2026-12-21)
- **B1: fixed** (leader ruling). A same-id title or artist change is a new track with `youtube_id: null` and `META_INCOMPLETE`, counted in `observations.title_changes_same_id`. Tests: `watcher.test.ts` T08/B1 (three cases).
- **B2: fixed.** The id is read only from the player's iframe embed. Link selectors are gone. Tests: `watcher.test.ts` B2 and `missing.test.ts` B2.
- **B3: fixed.** No player means no track, and leaving sends "left". Fixture p9 was added. Test: `watcher.test.ts` B3.
- **B4: fixed.** There is a seq per message, retries keep it, and the background drops seq <= last applied on a per-tab chain (`lib/timeline-send.ts`, a small edit to `background.ts`/`meta.ts`). Tests: `send.test.ts`, including a reordered retry where C wins.
- **S1: fixed** (code-point cap; bidi and BOM stripped). **S2: fixed** (a fallback dialog needs key/tempo content). **S5: fixed** (2,048 cap).
- **S3: fixed** in plan.md. The cold-SW lag is recorded as a gap.
- **S4: partly fixed.** There is a console warning. The user-facing warning needs F3/F9 (follow-up).
- **Nits:** jsdom was signed off by the leader. The window flag is still unit-tested only. The year nulling under R02 is documented in the code.

## Re-review at e71d85c (reviewer, 2026-12-21)

**Verdict: APPROVE.** The leader must resolve one merge conflict with F9 (see below).

Checks: `npx vitest run` gives 259 passed and 2 skipped; `npx tsc --noEmit` exits 0. I reran probes P1 to P5 against e71d85c.

| Finding | Status | Evidence |
|---|---|---|
| B1 same id, new title | fixed | P3: the second event is `{youtube_id: null, title: B}` and the block has `META_INCOMPLETE`. That is a new boundary, and A's id is not reused. When the real id arrives later, it upgrades the track without a second boundary (`scrape.ts` `classify`, `upgradeId`). |
| B2 doc-wide id | fixed | P1: `youtube_id` is null with source `none`. The id comes only from the player's iframe `src`; `href` is no longer read. |
| B3 heading as track | fixed | P2: `/search` gives all nulls, `playerPresent: false` and `layout_changed`, and no track. The new fixture p9 covers it. |
| B4 reorder | fixed | `timeline-send.ts` gives each message a monotonic `seq`, and a retry keeps its seq. `background.ts` runs one chain per tab and drops any `seq <= last`. Messages without `seq` (the F3 test hook, older senders) are still applied. |
| S1 | fixed | P4 caps at 500 code points with the emoji kept whole, and P4b strips U+202E. |
| S2, S3, S5 | fixed | The dialog must look like the Metadata dialog. The comments now say "leading edge". `MAX_URL` is 2048. |
| S4 | partly fixed | The script now logs a warning; the user-facing warning is a follow-up. Accepted. |

### F3 and F9 files (`background.ts`, `meta.ts`)
- F3 capture does not break. `seq?` is optional, `isTimelineMessage` is unchanged, the offscreen stamping is untouched, and the F3 tests pass. Each message now does a `storage.session.get` before it is forwarded. That adds about 1 ms before the frame stamp, and a slow `toOffscreen` delays the next message for the same tab. Both are acceptable.
- **F9 collision: a real conflict, but trivial.** `git merge-tree team/f10-scraper team/f9-uploader` gives one conflict in `background.ts`, in the top-level constants block. F10 adds `const timelineChains = new Map…`, and F9 rewrote the same lines (`ALARM`, `STATUS_ALARM`, …). Resolution: keep F9's block and add F10's `timelineChains` line. The timeline handler and the `isNewer` import merge cleanly. `meta.ts` does not conflict. Whichever of F9 and F10 merges second must resolve the conflict and rerun the extension tests.

### Minor, no need to block
- `seq` is wall-clock based (`performance.timeOrigin`). If the clock steps backwards between two page loads in one tab, messages are dropped until the new clock passes the stored seq. A fix would be to reset the per-tab last seq when `sender.documentId` changes. This is a follow-up.
- `timelineChains` is never cleared when a tab closes. A service-worker restart frees it, so the leak is negligible.
- The leader's B1 ruling makes a cosmetic title edit under the same id (for example "(Remastered)") a new boundary. That is R1-safe, because it gives a red/yellow split rather than a wrong label.
