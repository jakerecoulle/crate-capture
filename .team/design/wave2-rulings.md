# Wave 2 rulings (leader, 2026-12-21, overnight)

These are answers to the "Ambiguities" sections of the F6, F7, F8 and F11 test plans. When a ruling and the spec disagree, the ruling wins. Where I was unsure, I picked whatever gives **more alerts, never fewer** (R1).

## F6 service core
- **A1.** F6 has its own small frame-exact slicer for the stub (it uses `buffer_start_frame` and soundfile). F12 swaps in F7's `cut.py`. Test X04 compares the two once both exist.
- **A2.** Yes: fsync the directory after the rename, before returning 202.
- **A3.** Accept PCM s16, s24 and float32, mono or stereo, including WAVE_FORMAT_EXTENSIBLE. Anything else returns 415 `UNSUPPORTED_AUDIO`.
- **A4.** The cursor covers every event type. The inserter skips non-insert events but still moves past them.
- **A5.** A second ack for the same seq with a different status returns 409 `ACK_CONFLICT`. The first ack wins.
- **A6.** Accepted as recommended: `needs_review` counts every unreviewed yellow or red. Dismissing an Inbox item clears only the Inbox. An `insert_failed` stays counted until it is reviewed.
- **A7.** An insert event stays pending until acked. A redelivery returns the identical event (same seq, same payload).
- **A8.** F6 sets `SILENT_CAPTURE` at ingest when `capture_health.peak == 0`. That makes a red result with no analysis. F7 checks the samples again (F7 A6).
- **A9.** Yes: check the Host header. Only `127.0.0.1:47823` and `localhost:47823` are accepted; anything else gets 421. Also check Origin for the extension.
- **A10.** `/health` and `/ready` carry `"pipeline": "stub"`, and `/status` shows a warning while the stub is in use.
- **A11.** UPPER_SNAKE everywhere. The lowercase table in §3.1 is wrong; the schema wins.

## F7 segmentation + cut
- **A1.** F7 defines `SegmentPlan` (a frozen dataclass) in its plan.md. F12 consumes it as written.
- **A2.** If `buffer_start_frame` is missing, use 0 and give a yellow `META_INCOMPLETE`.
- **A3.** Timeline guard: ±250 ms. A region within 250 ms of a track change gives a yellow `TRACK_BOUNDARY_NEAR`.
- **A4.** A region that straddles a silence run with no track change gives a yellow `REGION_HAS_GAP`.
- **A5.** A non-Samplette tab with a one-entry timeline gives `TIMELINE_MISSING`, at the level §4.1 sets.
- **A6.** Recompute peak from the samples; the samples win. If the recomputed peak is 0, the result is `SILENT_CAPTURE`. If it differs from the meta peak, add a note.
- **A7.** `clamped_start == true` gives a yellow `REGION_CLAMPED`.
- **A8.** F7 owns `CLIP_TOO_SHORT`: red under 1.0 s. F5's under-30 s yellow cap stays.
- **A9.** Noted for the F11 labels. No rule now.

The new codes `META_INCOMPLETE`, `TRACK_BOUNDARY_NEAR`, `REGION_HAS_GAP`, `REGION_CLAMPED` and `CLIP_TOO_SHORT` need rows in F5's table and in docs/confidence.md. That is a follow-up, done when F12 wires F7 into scoring.

## F8 device brain
- **A1.** Done on main: `event/1` insert payload now **requires `clip_len_s`**. F8 checks that the last marker equals `clip_len_s` within 2 ms, or rejects the plan.
- **A2.** When `warp.mode == none`, send no `set_warping` op, and readback doesn't check warping. The clip is red, with `?` on the BPM.
- **A3.** The level sets the color. If `color_rgb` doesn't match the level's color, reject the plan.
- **A4.** Yes, validate names: yellow and red must contain `?` or `!`; green must contain neither. On a mismatch, reject the plan (insert fails red).
- **A5.** Strict name equality.
- **A6.** Compare paths after realpath on both sides.
- **A7.** If `stale` is missing, treat the event as stale (Inbox, visible), never as an auto-insert.
- **A8.** Run one op list at a time. On a timeout the executor stays busy until its result or a device reload, and the ack is failed with `EXECUTOR_TIMEOUT`.
- **A9.** Stop polling as the inserter until the pending ack is delivered (with backoff).
- **A10.** Don't poll while ops are running.
- **A11.** Keep the instance uuid in `~/Library/Application Support/crate-capture/device-id`. Never in an Ableton folder.
- **A12.** Names: at most 64 characters, control characters stripped, Unicode kept.
- **A13.** `fs.stat` is fine. Get the library root from the service's `/health`.
- **A14.** Ack unknown event types as `ignored` and move the cursor on.
- **A15.** Log the Node version at boot. Use only Node 18 features.
- **A16.** F14 owns the restart supervisor (the patcher UI). F8 exits cleanly and can restart.

## F11 golden harness
- **A1.** The developer defines and documents the four file schemas. They are validated in tests.
- **A2.** Empty corpus: exit 0, "provisional", with a warning. Degenerate input (labels pointing at missing snapshots): exit 2.
- **A3.** BPM is wrong if |value/label − 1| > 2%.
- **A4.** Gate both `bpm.value` and `warp_bpm`. Either one off means wrong.
- **A5.** Score a green only on its labelled parts. An unlabelled part never counts as correct.
- **A6.** An atonal clip is labelled `none`. A green key on it is a wrong-green.
- **A7.** A wrong downbeat on a green clip counts as a wrong-green (R4).
- **A8.** Removing a clip needs a corpus change-log entry and a line in the report.
- **A9.** `accept` refuses if it would add wrong-greens. `--force-with-reason` records the reason.
- **A10.** The report shows baseline.json's sha, and CI recomputes it.
- **A11.** Provisional state: exit 0 with a warning annotation.
- **A12.** Dedupe by audio sha.
- **A13.** CI uses committed snapshots only and never extracts audio with S-KEY. Extraction runs locally or on the macOS nightly.
- **A14.** Export resolves verdict-only reviews to absolute values.
- **A15.** Gold labels are: label page, review with a value, audit answer, and Apply (you chose the value in Live).
- **A16.** Strict SER: a green in the wrong octave class is wrong.
- **A17.** Use the one-sided upper Clopper-Pearson bound.
- **A18.** F11 proposes threshold values in its report, and the leader commits them. F11 may add the `[estimators]` namespace to thresholds.toml (the F4/F5 key follow-up), since F5 is merged.
- **A19.** Snapshots are keyed by analyzer version, and history is kept.
- **A20.** Yes: add `golden` to `ci-ok`'s needs. F11 may make that one-line change in ci.yml.

## F9 uploader + badge
- **Service unreachable:** keep F3's behaviour: a red `SERVICE_UNREACHABLE` badge after 3 failed attempts (about 3 min) and one notification. The spec's grey `!` after 2 min is replaced, because a louder alert serves R1.
- **Badge precedence, highest first:**
  1. unresolved red alert;
  2. dead letters;
  3. the `needs_review` count;
  4. the calibrating dot;
  5. idle.
- **Other gaps:** take the R1-safer reading, and log each choice in plan.md.

## F10 scraper
- **Hosts:** `samplette.io` and its subdomains only. The content script runs in the top frame. YouTube iframes are not touched; frame-level seek events are F21 (deferred).
- **Fixtures:** the agent builds them. Five real saved pages are a user follow-up (morning review). Mark tests made from synthetic fixtures.
- **Other gaps:** take the R1-safer reading, and log each choice in plan.md.

## Cross-feature (from builds)
- **F8 A14:** ack.v1 has no `ignored` status. Unknown event types are logged, never acked, and the cursor moves past them on the device. There is no contract change.
- **Lease:** sticky, not latest-wins. F8's bench showed 21 tracks for 20 captures when two Live instances raced. F6 makes the lease sticky: a holder keeps the lease until it expires, and a second device becomes the observer.
- **F_FULLFSYNC:** accepted, about 30 ms per upload.
- **F17 `/label` origin allow-list:** a follow-up for F17.
- **F7's 5 new reason codes:** they need rows in F5's REASONS table and docs/confidence.md. This is a small task done now, before F12.
