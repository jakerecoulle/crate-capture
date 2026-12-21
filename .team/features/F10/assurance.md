# F10 assurance: Samplette scraper + track timeline

Tester: assurance, 2026-12-21. Branch `team/f10-scraper` (ca7598d, PR #93) merged with current main (aa26fbc) in a throwaway worktree
(`scratch/f10-it`); main and the F10 worktree were not touched. Peer review: APPROVE.

## Verdict: SHIP WITH FOLLOW-UPS

No blocker. Everything that can be exercised against local fixtures passes. The scraper has never seen real Samplette markup (see C1).

## Setup (real Chromium, no real traffic)
- Built extension (`wxt build`), loaded with `--load-extension`, F3 armed and marking through `__cc`, POST to a local fake service.
- `samplette.io`, `www.samplette.io` and three look-alike hosts were mapped to the local fixture server with
  `--host-resolver-rules=MAP ... 127.0.0.1,MAP * ~NOTFOUND,EXCLUDE 127.0.0.1`. Every other host (incl. youtube.com) resolves to nothing.
  The server's host log (N6) shows only the mapped hosts. This is the faithful setup: the manifest `matches` run unchanged.
- Fixture pages are synthetic (player section, iframe `youtube.com/embed/<id>`, sidebar YouTube link). Audio is a separate `<audio>` playing one tone per track, so the audio itself gives the true boundary.
- Spec: `.team/features/F10/it/f10-it.spec.ts` (copy of `extension/tests/e2e/f10-it.spec.ts` in the scratch tree).

## Results

| Case | Result | Evidence |
|---|---|---|
| Unit: `npx vitest run` | pass | 18 files, 259 passed, 2 skipped |
| `tsc --noEmit` (after `wxt prepare`) | pass | exit 0 |
| Existing e2e `capture.spec.ts` (F3, 13 tests) | pass | 13 passed, 2 skipped (@local-only) |
| E1 five SPA next-sample while armed: ids in order, newest seq wins | pass | timeline = t0..t5; seqs strictly increasing at the SW; stored `track:<tab>`.seq = max; block = t5, warnings only `no_key,no_tempo` |
| E1 boundary vs audio change | pass | event stamped 46-81 ms AFTER the audible change (3 runs); DOM change to SW receipt 153-154 ms every time; limit 250 ms |
| E2 rapid skip A->B->C 120 ms apart, then D | pass | timeline [A, C, D]; B (live 120 ms) not emitted (G9, documented); final = D |
| E3 id first, title 300 ms later, and the reverse | pass | no event pairs a new id with the old title; entry for the id-first case has title null + `meta_inconsistent`; ends on the right id/title |
| N1 loadVideoById, same iframe `src` | pass | boundary per track with `youtube_id:null`, new title, `META_INCOMPLETE`; no old id carried; boundary +93 ms vs audio |
| N2 sidebar YouTube link while the player loads | pass | `SIDEBARlink1` appears nowhere (messages, meta); timeline [t0, t1], no false boundary |
| N3 non-samplette origin: 127.0.0.1, `notsamplette.io`, `samplette.io.evil.test` | pass | 0 messages, no content-script flag, `timeline: []`, no `samplette` |
| N4a samplette.io inside another origin's iframe | pass | 0 messages, empty timeline, no samplette |
| N4b samplette iframe inside a samplette page (other track) | pass | only frame 0 reports; the inner frame's ids absent from meta |
| N5a page with only an h1 (no player) | pass | 0 messages, empty timeline, no samplette |
| N5b SPA route from player to heading-only page | pass (see M2) | block replaced by `no_sample_loaded`; a null-identity `track` entry is added to the timeline |
| R1 `www.samplette.io` is matched | pass | one entry, valid |
| N6 no real traffic | pass | host log: samplette.io, www.samplette.io, notsamplette.io, samplette.io.evil.test, evil-top.test, 127.0.0.1 |
| Contract: every uploaded meta above vs `capture-meta.v1.json` (+ `common.v1.json`, ajv 2020) | pass | `schemaOk` asserted in all 11 captures |
| Cold SW (stopped worker) boundary lag | NOT RUN | `ServiceWorker.stopAllWorkers` and a 45 s idle wait both left the worker alive (armed tab: offscreen keeps it up). Unit tests cover the retry and seq drop (`send.test.ts`) |
| Out-of-order delivery (B4) end to end | NOT RUN | needs a stopped SW; covered by unit test with a rejecting transport only |
| Plan cases without a vitest or e2e hit by id: R09 orphan warning to user, R14/G5 playback rate, T21 reload while armed, E04 sender spoofing, N05 fixture hygiene | not run | R09 is a console warning only (review S4); `playback_rate` is still null (F3 X5, no owner); E04 holds by construction (only `sender.tab` is trusted, no `externally_connectable`) |

## Concerns

**Major**
- **M1: Selectors are verified only against synthetic fixtures.** Pass here proves the scraper agrees with the developer's guess of the markup, not with samplette.io (known and labelled; plan G14). If the real markup differs, every capture goes out with `layout_changed` and an empty or null-id timeline, so F7 falls to silence-only splitting. Not silent (warnings reach the service), but the feature does nothing until real saves exist. Owner: user (save pages) then F10 dev. Ship is fine only if the leader records this deferral and the user does the M01 manual check on the real site before relying on it.

**Minor**
- **M2: Leaving the player adds a null-identity `track` entry to the timeline** (N5b). F7's `_timeline` (branch `team/f7-segment`, not on main) counts any entry that follows a different identity as a boundary, so a clip spanning the leave gets a split at a point where the audio may not change. Likely harmless (the iframe unmounts and audio stops), but unverified. Re-test when F7 and F10 are both on main. Owner: F7 dev / leader.
- **M3: Same-iframe track changes (N1, E3 title-first) leave `youtube_id: null` in the timeline entry for good**, because the event is frozen at emit time; the later id appears only in the samplette block. F7's `metadata_for_run` then returns `META_TRACK_UNKNOWN` and drops Samplette key/tempo for those runs. Safe direction (less metadata, never wrong), but real Samplette may use `loadVideoById` commonly, which would make key/tempo rarely usable. Input to F21. Owner: F10 dev (follow-up).
- **M4: Boundary margin is about 170 ms against the 250 ms window on a warm worker** (fixed 153 ms debounce+hold, plus about 0 to 80 ms). A cold SW wake adds to it and I could not measure that. On the real site the audio may change before or after the DOM, so the offset can differ. Recheck in M01 with a real capture. Owner: F10 dev / leader.
- **M5: Intermediate tracks shorter than about 150 ms are not emitted** (E2). Matches the documented G9 choice.
- **M6: Orphaned content script (extension reloaded) warns only in the console**, as review S4 said; user-facing warning needs F3/F9. Already a follow-up.
- **M7: `package.json` and lock change (+536 lines, jsdom and its types) belong to F3**; and the dev-only `@types/jsdom ^30` with `jsdom ^29` major mismatch from review nits. Leader to acknowledge at merge.

## Notes for the leader
- The throwaway merge was clean (3 files, none under `extension/`). PR #93 still has the F9 conflict noted in review.
- I did not run the Python suites; the merge only touched `service/tests/unit/estimators/test_real_models.py`.
- `.output`, `.wxt` and a `node_modules` symlink exist only in the scratch tree `/tmp/scratch/scratchpad/f10it`.
