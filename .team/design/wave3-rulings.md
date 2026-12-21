# Wave 3 rulings (leader, 2026-12-22)

Rule: when unsure, take the R1-safe reading (more alerts, never fewer); log the choice in plan.md.

## F12 pipeline + /analyze
- **A1:** the parent scores. The child returns signals/1 plus segment notes; the parent validates them, scores with the live thresholds, and commits.
- **A2:** `ctx.after_delivery()` stays the single finalisation hook. Add a contract test (T56–T58) proving every path calls it.
- **A3:** PEAK_MISMATCH goes into analysis-<n>.json and the log, as a note only. It never changes the level.
- **A4:** missing or corrupt models: each boot failure counts as an attempt, with backoff. The capture ends red `ANALYZER_UNAVAILABLE` and alerts within about 1 min. Register the code in F5 REASONS (red, system). Doc: a capture with this code needs `redeliver` once the models are fixed.
- **A5:** accepted. Three service crashes mid-job end in red ANALYSIS_FAILED. A re-analyse command is a follow-up.
- **A6:** `/analyze` accepts WAV, AIFF and FLAC through libsndfile. Anything else gets 415 `UNSUPPORTED_AUDIO`, with a message the device can show.
- **A7:** the device raises `UNSAVED_CLIP` (F14). `/analyze` with no path returns 400.
- **A8:** cache key = (realpath, st_ino, size, st_mtime_ns, region, analyzer_version).
- **A9:** clip_path stays the cut clip.wav whenever the buffer was readable. For BUFFER_UNREADABLE, keep the current path, so F8 fails the insert red and loudly. There is no contract change.
- **A10:** markers are relative to the start of the file. `segment` reports the region that was analysed.
- **A11:** priority means next in the queue, with no preemption. The 504 is documented.
- **A12:** `/analyze` never writes to the library or the captures table. Its cache is in memory (LRU 32) plus disk under the state dir.
- **A13:** keep `after_event_append`. `stub_analyzing` becomes `analyzing`. Document both for F19.
- **A14:** recycle the child after 50 jobs or when RSS exceeds 2.5 GB. A recycle does not count as an attempt.
- **A15:** use the timeline entry under the region (`plan.track`) whenever its youtube id differs from samplette.youtube_id. Use the Samplette fields only when they agree. If neither is reliable, the result is yellow META_INCOMPLETE.

## F13 alerts
- **A1:** `set_runner(fn)` seam, with the default subprocess runner (timeout 5 s).
- **A2:** a notification lost to kill -9 is accepted and documented. Other channels still flag the capture: the device list, the badge and the clip color.
- **A3:** F13 may add a one-line `alerts.shutdown()` call in app.py lifespan that flushes the pending summary.
- **A4:** no sound by default. Sound is a taste call for the user (morning review).
- **A5:** `/status` gains `alerts: {ok, last_failure_at}`. F13 may make that small edit to F6's file. The popup banner comes later (F9 follow-up).
- **A6:** `alerts.send_test()` ships now. The `crate-capture alert-test` CLI comes with F15.
- **A7:** a global 10 s window. A red notification always goes out immediately and is never merged into a yellow summary.
- **A8:** on non-macOS, notify returns False and logs a warning. No skips.

## F16 sync folder
- **A1:** copy clip.wav, then buffer.wav, then analysis-*.json, then meta.json last as the completion marker. Copy only after delivery.
- **A2:** `sync.configure(ctx)`, called from AppContext.after_delivery. One line in app.py is allowed.
- **A3:** keep the order. enqueue is O(1) (S23).
- **A4:** never create the sync_dir root; create only subdirs under an existing root. If the root is missing, that's SYNC_DIR_INVALID: retry later and don't copy. There is no sentinel file; it's too much friction for the user. An unmounted volume makes the root disappear, which this covers.
- **A5:** changing sync_dir does not re-copy. `--resync` is a follow-up.
- **A6:** a missing source raises SYNC_SOURCE_MISSING. The capture isn't marked synced, retries stop after 3 passes, and it stays in the backlog count.
- **A7:** a deleted destination folder is not re-copied. That's a follow-up.
- **A8:** the codes SYNC_FAILED, SYNC_DIR_INVALID and SYNC_SOURCE_MISSING are info level in the registry. They show in /status.last_errors, coalesced. No notification.
- **A9:** hash while copying, then re-read the destination and compare. No new column.
- **A10:** add the `sync_retry_s` config field (default 300) to config.py. That one-line edit is allowed.

## Shared-file etiquette
- F12, F13 and F16 all touch app.py. Keep each edit to the minimum lines.
- Merge main before opening the PR. The leader resolves conflicts.

## F14 device UI
- **A1:** lease release becomes its own small F6 ticket, "F6b": a release endpoint on clean shutdown plus a shorter TTL. It lands before F14. Until then, F14 shows a visible "waiting for lease (Ns)" state.
- **A2:** Confirm on a green audit records `correct` for each dimension shown, with source `audit`. It counts as a gold label. Skip leaves the item in Audit.
- **A3:** a bare Apply of the service result is NOT a label. Only an Apply where the user changed or picked a value posts `source=apply`, and only that is gold. This protects the gate from greens that confirm themselves.
- **A4:** never delete tracks. An orphan track is renamed `? capture failed` and colored red, and the user is told to remove it.
- **A5:** order is failed inserts, then red, then yellow, newest first within each.
- **A6:** accepted as suggested.
- **A7:** analyze the first audio file and say so. Never queue.
- **A8:** observers get the lists and reviews. Insert is disabled, with the reason shown.
- **A9:** no offline queue. Keep the item, show the error, and let the user retry.
- **A10:** yes, write `device/tools/f14_fixture_set.md`. Live runs use new unsaved sets only, and the leader drives them.

## F15 install / upgrade / rollback / doctor
- **A1:** yes, add `CRATE_LABEL` and `CRATE_CAPTURE_PORT` overrides. The harness refuses to run with defaults against the real HOME.
- **A2 (safety):** by default the installer must NOT write into the Ableton user folders or read Ableton's preferences. It installs the device at `~/Library/Application Support/crate-capture/device/CrateCapture.amxd` and prints how to drag it into Live. A copy elsewhere happens only when the user passes `--device-dir <path>` explicitly. Tests never point `--device-dir` at a real Ableton folder.
- **A3:** support both a local bundle path and a tag via `gh release download`. Tests use local bundles.
- **A4:** accepted. `--purge` needs a typed confirmation.
- **A5:** accepted. In a release install, a stub pipeline is an error and calibrating is a warning.
- **A6:** accepted. Migrations are additive only. `--restore-db` is explicit, never silent.
- **A7:** accepted. No drain; print the in-flight counts.
- **A8:** accepted. Use bootstrap/bootout/kickstart -k/print under gui/$UID, and state the minimum macOS version.
- **A9:** accepted. 60 s, plus a `CRATE_READY_TIMEOUT_S` env.
- **A10:** accepted. Use a rotating file handler in the service.
- **A11:** accepted. A weekly macOS workflow with the test label, plus ubuntu shim tests on PRs that touch scripts/**.

## F17 reviews + labeling page
- **A1:** accepted. A skip never clears.
- **A2:** accepted. Allow the extension origin plus the service's own origins, require a JSON content type on POSTs, keep the Host check, and add no CORS headers.
- **A3:** same as F14 A3.
- **A4:** accepted in full. An audited wrong green gets a red banner on the device and popup, a doctor warning, and one F13 notification per new wrong green. Add `AUDIT_WRONG_GREEN` as a red system code.
- **A5:** accepted. Use the fused `bpm.value`, and print the result on the button.
- **A6:** accepted. Failed inserts first, then red, then yellow, oldest first, because the page is a work queue (unlike the device list).
- **A7:** accepted. 409 `REVIEW_CONFLICT`, and the first one wins.
- **A8–A12:** accepted. A prefill is never gold without an explicit confirm.
