# Critique: pragmatist lens, on robustness and skeptic

## Shared ground (all three drafts agree, so the leader can lock it)
- The bridge is the M4L device, plus `Song.create_audio_track(-1)` and `Track.create_audio_clip(path, pos)`. The new clip is found by diffing `arrangement_clips`.
- After create we always set `warping=0` and read it back.
- `afconvert` turns phone audio into WAV.
- Failed tracks get a flag; we never delete them.
- BPM, key and grid are parked behind a git tag.
- Firebase is out (needs a card). Supabase is out (projects pause when idle).

## draft-robustness

**Overbuilt**
- **It keeps the Python service, a SQLite ledger, the event log, the lease, launchd and release folders.** That is the whole v1 transport, for one user and one Live instance.
  - It also adds a failure mode the user must fix: `service_down`, "helper isn't running, Start helper".
  - The draft's own best idea undercuts this. It says "the Live set itself is the dedupe ledger" (§2). If Live is the ledger, the SQLite ledger and the lease protect nothing that the path scan doesn't already protect.
- **The R2 relay with two scoped tokens, QR pairing, Keychain storage and `/status/<drop_id>` receipts.** It is well designed, but:
  - It needs a new Cloudflare account and a Worker to deploy and rotate.
  - It adds about 5 extra failure states (`uploaded`, `fetching`, `relay_down`, `relay_auth`, re-pair).
  - That is the opposite of "iteration 2 is a small addition".
- **19 UI states.** The designer needs about 10. `uploaded`, `fetching` and `duplicate` collapse into "Sending…" and "Placed".
- **The release-folder and feature-flag rollback.** With no service there is nothing to symlink. Rollback means reinstalling the tagged `.amxd` and extension.

**Good ideas I'm stealing**
- **`find_arrangement_clip_by_path` before create.** It gives durable exactly-once that survives a Node restart, for about 20 lines.
- **Never hand Live a path inside a sync folder.** Copy the file into `drops/` first. Otherwise the clip goes "media offline" when the file is evicted. My draft only did this for m4a; it now does it for every file.
- **`looping=0` alongside `warping=0`, the 100 ms × 10 readback, and a loud `WARP_STUCK`.**
- **Wait while arrangement recording is on and playing** (`waiting_for_recording`).
- **One insert at a time, at least 250 ms apart.** A burst of 20 memos queues instead of flooding Live.
- **A watchdog on every non-terminal state**, so no spinner runs forever.
- **The stale rule as a number:** a drop older than 10 min waits for "Drop in". I had no number.
- **The Live bench rows T-L1 to T-L7.** I'm merging them with the skeptic's spikes.

**Missing or wrong**
- **Q1 recommends the insert marker (`start_time`) while playing.** That is not "at the playhead". The user would see the clip land at the bar where playback began, maybe minutes back. The skeptic's rule is better (below).
- **"Dropbox: no gain over iCloud" is wrong.** Dropbox is installed (the skeptic checked). Its sync is push-based and usually fast. iCloud is the one with documented multi-minute stalls. Both have dataless placeholders, which a copy into `drops/` fixes.

## draft-skeptic

**Right where I was not**
- **K1 playhead rule.** Stopped: use `current_song_time`. Playing: use the song time from when the user pressed **Record**. The popup already polls `/v2/status`, so this costs nothing. Adopted.
- **K2 undo.** Every LOM set is an undo step. Cut the steps:
  - No colour.
  - **Name the WAV file with the friendly name**, so Live's default clip name is already right and the `set_clip_name` step goes.
  - Count the undo steps in the Live run.
- **K3 presence.** Tell the user, once in the docs, that they can add the device to their default set themselves.
- **K10 Session view.** If the Arranger isn't visible, the success line adds "press Tab to see it". The check is read-only (`Application.View.is_view_visible`, **unverified**).
- **K7.** The clip id came back as 0 before 12.2.13, so diff anyway. The installed Live is **12.4.17**, not the 12.4.16 I wrote.

**Overbuilt or wrong**
- **It also keeps the local service and the long-poll** ("one insert queue in the service"). The queue fits in Node within the device: a 30-line FIFO. Keeping Python means a second process, a venv, launchd and the `service_down` state. That buys nothing at one user.
- **iCloud as the phone default.** Its own evidence (K8) shows 20-minute stalls and 30 s share-sheet hangs. It picks iCloud mainly to avoid "needs the Dropbox app". The user already uses Dropbox (charter, 2026-12-21).

**Missing**
- **Distinguishing "Live closed" from "device not in this set".** Without a service, mine can't either. Both show one message that carries both fixes. I accept that trade-off; robustness's split needs the service.

## Relay verdict: a folder source; default Dropbox, iCloud by config, R2 only as an escape hatch
- **The watcher doesn't care which provider it reads.** It is a path setting, so supporting both Dropbox and iCloud costs zero extra code.
- **Default Dropbox:**
  - It costs $0 and needs no new account; the app is already installed.
  - Shortcuts has a native Dropbox "Save File" action.
  - Sync is push-based, and there are fewer stall reports than for iCloud.
- **iCloud** is the setting for users without Dropbox.
- **Spike S4 decides on data.** Measure p50/p90 time from Shortcut to a readable file on the Mac, for both. Then:
  - Ship a folder source if either one has p90 ≤ 60 s.
  - Go to R2 only if both fail. R2 is then a new `sources/r2.mjs` plus the Worker, with no change to ingest or the device.
- **What R2 really buys** is a receipt on the phone and about 2 s latency. It costs an account, a Worker and token pairing. That isn't worth it until the folder path is shown to annoy the user.

## Leader asks
1. Lock the three-way agreement above.
2. Decide service vs no service. Pragmatist says none: Node in the device serves. Robustness keeps it, mainly to tell "Live closed" from "device missing".
3. Lock the playhead rule: K1 (a).
