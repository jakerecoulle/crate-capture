- (minor) m2 add the 95% upper bound to the calibration report · m3 add a held-out split and an ongoing SER audit · m7 make `ALERT_FAILED` visible to the user, and add a SELFTEST row for events queued while Node is down · m9 F16 sync file list and an outbox size cap · m10 check whether branch protection on the free private repo supports required checks · m11 charter wording notes, and a test with a non-Samplette tab. Owner: the PM assigns these to the features.
- (minor, F6) The serializer test must assert that capture.level == result.level; JSON Schema can't check this. (from the F0 re-review)
- (minor, F6/F13) error_body.code is lowercase, but /status records ALERT_FAILED in upper case. Choose one form; leader's preference is upper case, matching the reason codes. (from F0 quality)
- (minor, F5/F8) The warp plan's last marker must sit at the end of clip.wav, because Live's tail marker plays audio after the last marker at its guessed tempo. Enforce it in F5 (told) and assert it in the F8 plan validation. (from the F2 re-review)
- (minor, F8) Handle the new device code PREVIOUS_INSERT_FAILED: surface it red and offer a retry. (from the F2 re-review)
- (major-deferred, F20) F2 acceptance asks for inserts at project tempo 97 and 8 bars in sync by ear at 97; only 120 was run in Live (SELFTEST rows 8, 9). Run at 97 during the F20 Mac acceptance; R4 stays "tested", not "verified", until then. (from the F2 done-check)
- (minor, F20) SELFTEST row 12: legacy `js` engine parity on Live not run (v8 only in production); FakeLom covers both. Row 6 and row 10 are covered by readback rather than a visual warp-view check. (from the F2 done-check)
- (minor, F8) n1 and n2 from the F2 re-review: enforce last marker at clip.wav end in plan validation; map PREVIOUS_INSERT_FAILED. (from the F2 done-check)
- (minor, F2→F8/F20) Run the SELFTEST at tempo 97 (rows 8 and 9) and Live rows L22–L29 (transport playing, stress, odd paths, big set) during release (F20). Reject ops with a missing id or mode. Reject paths containing `..` (F8 checks them before sending). Add tests U23, U36 and U37. Check js-engine parity. (from F2 assurance and quality)
- (minor, F3 quality) Popup calls persist() on every 1 s refresh; request once, estimate() per tick. Owner: F9 (touches popup).
- (minor, F3 quality) Run manual F3-M01..M11 (branded Chrome, popup Arm, global hotkey, 48/96 kHz outputs) at F20; R2 stays "tested" until then. Document `mark_offset_ms` in the setup doc.
- (minor, F3 quality) Confirm `capture-e2e` is green on GitHub Actions at merge (not observed for this branch).
- (major, F5/F11) F4 bench: on 53 GiantSteps tracks, 3 of the 27 key results that would be green were wrong (11%, above the 5% gate). Before the first real use, tune the key-green thresholds (sk_margin, sk_vote) on GiantSteps so wrong-green is <=5%. Do it in F11 calibration; F5's thresholds.toml gets the interim values. GiantSteps is EDM only, so treat it as secondary evidence.
- (minor, F1→F3 merge) Once F2 and F3 are on main, turn the contract-consumer presence check from a warning into an error. (F1 review m3)
- (minor, F1/F4) Set `CRATE_CI=1` in the CI service job, and make S-KEY `load_checkpoint` refuse to run when it is set, so an unmarked test can't load non-commercial weights. (F1 review m4)
- (minor, F15) Make plist-lint fail when `scripts/launchd/` exists but the template doesn't. Tell F15 the template path. (F1 review m5)
- (minor, F1) Cache Playwright browsers in capture-e2e; use `!cancelled()` instead of `always()` for ci-ok. Check that a real docs-only PR runs no jobs. (F1 review m6–m8)
- (major, F1) Now that ci.yml is on main, prove the path filters and the "skipped but changed" case against real main. The first docs-only PR, the first service-only PR and the first extension PR (F3) should each run only their own jobs. Record the result in F1 bench.md. (F1 assurance)
- (decided, F1/#83) "A failing PR blocks merge" is rescoped to "ci-ok is red and the leader does not merge". Branch protection is unavailable on the free private plan. Close #83 with that note.
- (minor, F5) rm1/rm3 from the F5 re-review 2: `scoring/naming.py:36` applies the `2*warp` override whenever `octave_ambiguous` is set, so 120/80/80 (red) is named `120 BPM? (240)` instead of showing the runner-up 80; apply it only when warp_bpm or the shown BPM is in the band. At the band edges the double comes from the raw warp (`70 BPM? (139.9)`); use 2 x the shown number. Cosmetic: the level is already never green. (quality, F5 done-check)
- (minor, F5/F11) The octave band edges (about 70-95 BPM) and the 4% metadata tolerance are retuned from user labels in F11 (USER decision A, 2026-12-21). (quality, F5 done-check)
- (minor, F5/F4) F5's strict thresholds.toml loader rejects F4's override keys. Merge the two key sets, or namespace them as [estimators], before F11 tuning. (F4 re-review)
- (minor, F5) Name suffixes: 120/80/80 gets '(240)' where the alternative is really 80; band-edge names show '(139.9)'. The suffix should show the competing estimate, not always the double. (F5 re-review 2)
- (major, F11) BPM accuracy on real music is unmeasured; only synthetic clicks have been tested. Before calling green 'verified', measure BPM wrong-green on labelled real music: the GiantSteps tempo audio (annotations already downloaded; audio to fetch, with the user's dataset OK) plus the user's ~100 labels. (F4 quality)
- (minor, F5/F11) Assurance C7: the octave-risk band covers 70-95 only; 60-69 BPM (double 120-138) and very slow tempi can be green. Spec-conformant; revisit with user labels in F11. (F5 assurance)
- (minor, F5/F7) Assurance C8: nothing checks clip_len_s against active_s. The warp now needs the anchor at least 10 ms before the clip end; a sanity check (clip shorter than one beat) belongs in F7 when it builds the context. (F5 assurance)
- (minor, F3→F9) Add a test for 422 lastAlert. Quota failure is only tested by injection; do a real-quota manual check in F20. Popup calls persist() every second; cut that to once. Run manual checks F3-M01..M11 (user, 5-minute checklist).
- (minor, F6/leader, F8) Unknown event types: add `ignored` to `ack.v1` or drop wave2 A14; F8 currently warns and does not ack. (from the F8 done-check)
- (minor, F6, F8) Add `library_root` to `/health` so F8's A13 clip-in-library check is live; keep the lease sticky (F8 bench 8b: latest-wins double-inserts). (from the F8 done-check)
- (minor, F14/F20, F8) Run F8-L90..L95 and SELFTEST rows 13/14 in Live; node.script wiring in `.team/features/F8/bench.md` section 7. (from the F8 done-check)
- (minor, F8) m1 LEASE_LOST text should say the capture may also appear in the other set; m2 brain-only READBACK_MISMATCH leaves a green-looking clip; m5 name truncation vs flag (F5). (from the F8 review)
- (minor, F20) CI must run node tests with a file list, not a directory (Node 24); F8 note for the setup doc. (from the F8 done-check)
- (minor, F7 review m3) Scraper timeline latency beyond the +/-250 ms guard is not modelled (a track entry stamped 1-2 s late puts song B's start into A's run with A's metadata). F10 should measure poll latency; consider a wider guard. (F7 review, quality)
- (minor, F7 review m4/T05) A one-entry Samplette timeline over an unscraped track change gives no reason at all, and T05 (no timeline, crossfade) gives only yellow. F7 has no audio-novelty detector; assurance X02 must show neither reaches green. (F7 review, quality)
- (minor, F7 review m5) Region edge silence is measured on the region's 50 ms grid and the partial last frame is dropped, so edge silence of 1.0-1.1 s can be missed by `REGION_HAS_GAP`. Count a silent partial tail frame, as `silence_runs` does, or log beside the grid-bound silence note. (F7 re-review, quality)
- (minor, F7 review m6) F5 reason texts and docs/confidence.md are stale: `CLIP_TOO_SHORT` also fires on under 1.0 s of active audio in the region; `REGION_HAS_GAP` also fires on edge silence over 1.0 s or under 50% active. Update when F12 wires F7 in. (F7 re-review, quality)

## F8 (re-review, 2026-12-21)
- **minor**: after a Node restart, inserts pause 60–90 s until the old lease expires. This is accepted under ruling A11. Fix later: add a lease release on clean shutdown (needs an F6 endpoint). Owner: F6/F8.

## F8 assurance (2026-12-21)
- **major, deferred:** after a Node restart, inserts pause for about 100 s with default timings, until the old lease expires. Captures from that window wait in the Inbox: nothing is lost and nothing gets a wrong level. Fix: release the lease on clean shutdown plus a shorter lease TTL. This needs an F6 endpoint. Owner: F6/F8. Do this before F14 (Live wiring).
- **minor:** a rejected-ack retry is paced by the 25 s poll timeout, not by the 1/2/4 s backoff. The pacing is safe, but it isn't what was specified.
- **minor:** a timeout partway through the op list leaves an empty orphan track in Live. The insert is reported as failed (red). Clean up in F14.
- **minor:** F8 hasn't been tested against the real F6 service yet. Do that in the release integration test.
## F7 assurance (2026-12-21)
- **minor C2:** failure_result drops SILENT_INPUT. The level is already red, but the reason is lost. Owner: F5.
- **minor C3:** a track that starts after silence gives a red spans-tracks result. Over-alerting is the R1-safe direction; tune it with real captures. Owner: F7.
- **minor C5:** PEAK_MISMATCH is only a plan note and never reaches the result. Owner: F12.
- C1 and C4 are already fixed on main (BUFFER_UNREADABLE is registered, and the CLIP_TOO_SHORT text is updated).

## F6 assurance (2026-12-21)
- **minor m1:** a BUFFER_UNREADABLE event's clip_path points at the broken file. F8 then fails the insert, and the capture stays red. Use clip_path null for analysis failures. Owner: F6/F12.
- **minor m2:** alerts are a stub until F12/F9.
- **minor m3:** a request with no Host header gets a plain-text 400; it should be JSON error.v1.
- **minor m4:** F6 plan IDs aren't traceable to test names.

## F10 assurance (2026-12-21)
- **major, user:** only synthetic fixtures, so the real samplette.io markup is unverified. Needs 5 saved real pages (morning review). Metadata never raises a level, so a scrape miss can only lose labels or boundaries; it never produces a wrong 🟢.
- **minor:** the "left" event is a null-identity boundary for F7. Check how F7 treats it in F12.
- **minor:** cold service-worker lag and out-of-order delivery are not tested end to end.
- **minor:** loadVideoById leaves a null id in the timeline (by ruling B1).

## F9 (quality done-check, 2026-12-21)
- **major, leader/user (S3, plan D16):** a poison head record that keeps getting a 5xx blocks the queue in order, and it is re-POSTed about every 30 s with no limit. The user sees a red SERVICE_UNREACHABLE with the error code within about 3 min, so this is loud, not silent. Decide among: a "Mark as failed" action, an attempt cap that sends the record to dead, skipping the head while keeping its place, or backoff while `/status` is OK. Each one trades against "exactly once, in order".
- **minor (N3):** an F3-era `lastAlert` is now migrated into the alert set on first use (fixed with R10). Assurance re-checks it on an upgraded profile.
- **minor, F20 (bench §7, not measured):** real storage-quota exhaustion; branded Chrome and macOS SW eviction timing; SW heap during a 50 MB upload (no API in the worker); F9 paths with real tab audio (captures were injected); an upload that really takes longer than 2 min.
- **minor, F20:** the popup review list opens `/label?capture_id=`. Check it against F17's page once F17 lands.

## F9b popup "What the colors mean" panel (user request, 2026-12-21)
- An ⓘ panel in the Chrome popup with the same legend as F14 (shared text file from the F14 PR). Severity: minor (UX). Owner: F9 author after F14 merges.

## F10b real Samplette pages (leader finding, 2026-12-21) — MAJOR
- None of the F10 selectors match live samplette.io, so the scraper would return nothing. Real fixtures were captured, and the F10b developer is fixing it. Samplette's key/tempo come from AcousticBrainz, which is an algorithm, so treat them as hints only.

## F6 e04 CI flake (again, 2026-12-21)
- test_e04_ten_parked_waiters_all_wake failed once on PR #101 CI; a rerun passed. It's a timing test on a shared runner. Severity: minor (CI noise; adds about 8 min per hit). Owner: F6 author. Use an event-based wait, not wall-clock.

## F14 done-check (2026-12-21)
- (major, F6) F6b is not on main: no `/lease/release` and no `ttl_s` in service/src. F14 handles the missing endpoint (a 404 WARN on stop, 60 s TTL), but the 100 s insert pause after a Node restart stays until it lands. Run L29 after the merge.
- (minor, F15) The device holds no absolute path (`node.script node_main.mjs`). The installer must copy `node_main.mjs` + `src/node/` + `lom.js` + `observe.js` beside the installed .amxd.
- (minor, F17) The service should dedupe `source=apply` labels on (path, dimension, value). The device dedupe is lost on a Node restart.
- (minor, F14) Wire the `panel button <name> 0|1` enable states to the textbuttons after the Live look. Node already refuses disabled actions.
- (minor, F14) Show the observer-lease note on the Needs review tab too (review N3).
- (minor, F14) The committed `CrateCapture.amxd` is not rebuilt in PR #104. Run `f14_patcher.py install` and commit the frozen device after the Live run passes.
## F16 sync, assurance minors (2026-12-21)
- Under constant captures (one every 0.3 s) the first copy takes about 60 s and the backlog drains at roughly 1 per minute. Tune the quiet-pipeline wait. Minor.
- The SYNC_DIR_INVALID count reads like an event total, and the SOURCE_MISSING count resets on restart. Review nits N1–N7 are still open. Minor.

## F13 alerts, assurance minors (2026-12-21)
- notify_system has no production caller yet. Wire it from the service's system-red paths. Minor.
- No real banner was seen on screen in CI. The user confirmed banners appear on their Mac. Minor.

- **F17c (Major, next after F17 merges):** make AUDIT_WRONG_GREEN rate-based per the 2026-12-21 user decision. A single wrong green is a 🟡 note; red fires above 2× the target over a rolling 20 audits. Update the alert text and the legend. Owner: the F17 author.

## F3b silent capture, assurance minors (2026-12-21, assurance.md @ 8a21c15)
- EMPTY_INPUT means at least 3 s of empty input channels while armed, not empty input in the marked region; region silence is SILENT_CAPTURE (peak 0). Align the spec wording with the code. Minor. Owner: leader.
- A fresh arm has sound_s 0, so the popup and badge show the no-sound warning (NO♪) until the first audio arrives, which can flash briefly at start. Consider a short grace period. Minor. Owner: F3b author.
- No real-browser popup/badge run locally (audio rule). Add an e2e with stubbed capture. Minor. Owner: assurance.
- The tsc --noEmit errors reported were in node_modules types only, not in F3b. Minor. Owner: none (note).
## F17 reviews + labeling (2026-12-21)
- **Major, F12:** stamp `result.analyzer_version` with the full `snapshot.pinned_stamp()` (incl. `estimators_code`). Without it `crate-golden export` lists every clip as stale and writes no gold.
- **Minor, F14 / F9 / F15 (A4):** a red banner on the device and in the popup when `/status.audit.wrong_green > 0`, and a `doctor` warning. F17 provides `/status.audit` and `AUDIT_WRONG_GREEN` in `last_errors`.
- **Minor, F1/F17:** the browser tests (`scripts/bench/label_bench.mjs`: Enter never saves, failed save retry, no external requests, XSS, framing, cross-origin) run locally only. Add a CI job.
- **Minor, user:** the timed run (10 clips in under 5 min, by ear) can only be done by the user. Record it in `.team/features/F17/bench.md`.
- **Minor, F17 (review S1):** a clip that becomes stale keeps its earlier gold row in `labels.csv`; the report lists it as stale only.
- **Minor, F17 (review N1-N4):** path lookup is O(n) under the write lock; a missing clip.wav writes a stand-in sha; a merged row takes the newest dimension's source; `GET /v1/captures/{id}` is not in the Sec-Fetch-Site block.
- **F12 assurance minors (Minor):** a beatless tone gets a yellow BPM (should it be red NO_BEATS?); SILENT_INPUT wording is odd on short clips; the service fires real macOS notifications during tests. Check those notifications are silent and opt-in, per the no-sound rule.
- **F14 minor:** a crashed holder's unacked insert redelivers ~60 s after delivery (could be TTL + 5 s). Owner: F14/F6b author.
- **M1 follow-up (Minor):** `bpm.warp_bpm` reports 170 while the markers are at 85 after an octave crop. Make the reported value match the markers.
- **v2 extension follow-up (Minor, review m6):** nothing surfaces unsent v1 takes left in the old `crate-capture` IndexedDB; with the manifest key removed they also sit under the old extension id. Add a SETUP.md note, or a one-off export.
- **v2 extension follow-up (Minor, bench):** on a 5:00 take, about 2.8 s pass between the device receiving the body and the popup showing "placed". Profile the service worker's response path.
- **v2 extension follow-up (Minor):** no RSS was measured for the new Take buffer (it is computed at 57.6 MB for 5:00 at 48 kHz). Measure it in the Live gate run.

## From the #162 review (phone device)
- D4 rest: `GET /pair` still registers the Mac on first open (`POST /v1/macs`). It needs no secret and is capped per IP, but a "Set up" POST button would make GET side-effect free. Reloads now reuse the live code, and "New code" is a POST.
- D5: done. The log names the phone by its id, not its name.
- C1 (cloud): the device now retries a 4009 on its normal backoff. The DO's 90 s stale-socket window still decides how soon a crashed device is let back in.
