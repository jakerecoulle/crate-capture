# Review: PR #131 `team/v2-device` (Closes #125), ticket #132

Reviewer: peer (Dev, read-only). Head `d5b8e30`. Tests run in a clean worktree: `node --test` 57/57 pass (Node 24); CI `device` job passes on Node 22.
I rebuilt the device with `device_patcher.py build`, and the committed `CrateCapture.amxd` and `device/lom.js` came out byte-identical (`git status` clean, `cmp` equal).

## Verdict: **CHANGES**: 1 blocker, 3 major

## Blocker

**B1. A path mismatch makes every retry insert another track and clip** (`device/src/live/lom.js:221`, `:334`; `device/src/node/ingest.mjs:136`)
- Dedupe (`find_arrangement_clip_by_path`) and the readback both use exact `===` on `Clip.file_path`. The file name comes from the tab title as NFC (`ingest.mjs:26`).
- If Live reports the path in another form (NFD, as macOS file-system APIs usually return, or with a symlink resolved), two things break:
  - the readback fails with `READBACK_MISMATCH`. That maps to `LIVE_ERROR` ("Live refused the insert"), which is **not stored**, but the clip IS in Live;
  - the retry's dedupe misses, so the retry inserts again.
- Reproduced on FakeLive by making the fake return `file_path` in NFD for the title "Café del Mar" (script: `/tmp/scratch/scratchpad/nfd.mjs`):
  `attempt 1 500 LIVE_ERROR | tracks 3`, `attempt 2 … tracks 4`, `attempt 3 … tracks 5`.
- This breaks the contract's core promise: "never inserts twice".
- Fix (cheap):
  - match on the ASCII `/<drop_id>/` folder segment, or compare `normalize("NFC")` on both sides;
  - treat a readback mismatch on a placed clip as a stored "clip-in-Live" outcome, not `LIVE_ERROR`;
  - add a test with a non-ASCII title and an NFD path from the fake.
- Spike #123 must also record the exact `file_path` string Live returns for a non-ASCII name.

## Major

**M1. The cost of the R3 snapshot on a real set is unmeasured, and it can turn into LIVE_BUSY with a clip placed late** (`lom.js:176-187`, `:211-225`; `ingest.mjs:44`)
- `snapshot()` creates one `LiveAPI` object per clip slot of every track (tracks × scenes) and runs twice per insert. `findArrangementClipByPath` creates one per arrangement clip, with 2 gets each. All of it runs on Live's main thread.
- Example: 100 tracks × 200 scenes is about 20k LiveAPI objects for each snapshot.
- The bench (`bench.md`) only covers FakeLive.
- If the insert passes the 10 s `execTimeoutMs`:
  - Node answers `LIVE_BUSY` ("Live didn't answer"), but lom.js still places the clip afterwards;
  - the user sees an error, then a clip appears.
- Fix:
  - add a spike step (L5 already asks for 200 tracks) that times `snapshot` + scan;
  - consider reading `clip_slots`/`has_clip` more cheaply, or comparing only arrangement clip ids plus a session clip count taken from one get per track.

**M2. A watchdog can fail silently: lom.js's queue can stick forever** (`lom.js:438-444`)
- `drain()` only runs again from inside `job.done`'s `finally`. If `runRequest` throws before it calls `done` (for example, an exception thrown outside `pump`'s try), `BUSY` stays true. Every later exec, status polls included, then queues forever.
- Node then reports `LIVE_BUSY` for every drop until the device is reloaded, and nothing names the cause (R1).
- Fix: wrap the Task body in `try { … } catch (e) { emitResult(error) } finally-if-not-done { drain() }`.

**M3. B4 deletions are incomplete** (leader decision)
- `service/`, the Python CI jobs, the Makefile stubs (`Makefile:36`) and the v1 docs (`docs/live-api-notes.md`, `docs/contract.md`, `docs/labeling-internals.md`) are still in the tree. `v1-final` is not tagged.
- The PR body says this was left out on purpose.
- The v1 service still holds port 47823, so v2 cannot bind until it is stopped.
- Either merge with a follow-up ticket, or finish B4 here. The leader decides.
- The device-side deletions themselves are complete: nothing on the branch refers to `observe.js`, `main.mjs`, `plan.mjs`, `client.mjs`, `f14_patcher`, `m1_insert` or the fixtures.

## Minor

1. **The phone source takes `X-Drop-At`** (`server.mjs:97`, `ingest.mjs:107`). The contract says phone drops go at the playhead every time. Ignore `at` when `source === "phone"`.
2. **The month folder is computed on every attempt** (`ingest.mjs:142-146`). A retry that crosses a month boundary gets a new `wavPath`, so the dedupe misses. Derive the month from the uuidv7 timestamp, or drop the month folder.
3. **A retry rewrites the WAV under a clip that is already placed** (`ingest.mjs:161-165`). After `TRACKS_CHANGED` or `LIVE_BUSY`, the file a Live clip uses is replaced by rename. The bytes are the same, but Live may re-scan it. Skip the write if the file already exists with the same size.
4. **After 1 h of recording the drop fails as `LIVE_BUSY` ("Live didn't answer")** (`ingest.mjs:115`). That message is misleading. A named message such as "Live was recording for over an hour" is clearer (R1).
5. **Session-view recording produces a false `TRACKS_CHANGED`**. `snapshot` counts session clips (`lom.js:183`), but `RECORDING` only checks `record_mode` (Arrangement) (`lom.js:261`). The clip is still placed and a retry returns `duplicate`, but the user sees an alarming message.
6. **`reuse_track` trusts the name alone** (`lom.js:278`). The `track_id` comes from in-memory Node state, so it is safe in practice. But a user track that is named "? capture failed", is empty, and has the same LOM id (for example after a different set loads with recycled ids) would be renamed and recoloured. Also check that the colour is still `RED_RGB`.
7. **`readback` is skipped on `WARP_STUCK`**. Unchanged tracks are computed in the catch (`lom.js:391`) but never raise `TRACKS_CHANGED`. That is acceptable, but document it.
8. **`GET /v2/status` returns `live: null` when Live is silent** (`device.mjs:32`). The contract shows only an object. Add one line to the contract so the extension handles `null`.
9. **`placed` can come back without `track_number`/`bar`** if the readback has no `track_index` (`ingest.mjs:124-129`). That breaks the contract body. Return `LIVE_ERROR` with detail instead.
10. **Test gaps**:
    - nothing covers `READBACK_MISMATCH`;
    - the afconvert test passes a `.m4a` path, not the `.part` the server writes. I checked by hand that `afconvert` reads an m4a named `.part`, but the test should use `.part`;
    - there is no lom-level test that `reuse_track` with a foreign track id falls back to a new track (the ingest test covers only the renamed case).

## Nits
- `server.mjs:109`: an OPTIONS request with no Origin answers `Access-Control-Allow-Origin: null`. Omit the header instead.
- `ingest.mjs:159`: `TOO_LONG` is checked on the untrimmed length. A 5:10 take with 15 s of leading silence is refused. Confirm this with the leader.
- `.part` files are never cleaned at startup (`root/incoming`).

## What I checked and found right
- **Live safety**:
  - every mutation goes through `guard()` (`lom.js:190-200`): `create_audio_track(-1)` on the song; name/colour/`create_audio_clip` only on the track this request owns; warping/looping only on its own clip;
  - there are no save/open/delete/undo/select/arm calls in `lom.js`;
  - there are no observers at all: status is polled, and `drain` is deferred through `Task`;
  - `RECORDING` is refused before any mutation;
  - a failure flags our own empty track and never deletes it.
- The spike harness (`spike.js`) does play the transport, toggle the metronome and run `begin_undo_step`, but it is a separate device, is not wired into `CrateCapture.amxd`, and builds to `device/build/spike/`.
- **Server**:
  - `listen(port, "127.0.0.1")`;
  - Host must match exactly;
  - every http(s) or `null` Origin gets 403 on every endpoint;
  - POST requires a `chrome-extension://[a-p]{32}` Origin;
  - Content-Length and streamed bodies over 200 MB get 413;
  - `X-Drop-Id` must be a UUID;
  - `friendlyName` strips `/ \ :` and leading dots, so `..` becomes "Capture": no traversal;
  - files go under `~/Music/crate-capture/{incoming,drops}` only, never `~/Music/Ableton` or the User Library.
- **Ingest**:
  - tmp + rename for the WAV and `index.json`;
  - SILENT below −60 dBFS with a 50 ms pad and 0.2 s minimum;
  - `/usr/bin/afconvert` to LEI24 with a 60 s timeout;
  - 5:00 cap, plus 0.5 s of slack;
  - FIFO gap ≥ 250 ms (tested);
  - D4 rule;
  - `waiting_for_recording` via polling;
  - the retry storage rule matches the leader ruling (placed, duplicate and `WARP_STUCK` are stored; the rest is not).
- **Contract**: all 13 codes, HTTP statuses and messages match `errors.mjs`; 202 placing/`waiting_for_recording` and 404 are implemented; duplicate has the placed fields; `arranger_visible` is optional; CORS preflight headers match.
- **Ports**: tests bind only 47893–47911, never 47823. No key-shaped strings anywhere in `device/`, `contracts/` or `.team/v2/features/`.

## Spike #123 must confirm (LOM assumptions)
1. The exact string of `Clip.file_path` after `create_audio_clip`: Unicode normalization, symlinks, and whether "Collect All and Save" later changes it. B1 depends on this.
2. `Track.create_audio_clip(path, beats)` exists in 12.4.17, and the clip's `start_time` equals the requested beats within 1e-6 (`TOL_BEAT`, `lom.js:46`).
3. `warping = 0` and `looping = 0` stick within 1 s with Auto-Warp on.
4. `live_app view.is_view_visible("Arranger")` works, and inserting while Session view is showing still lands the clip.
5. `Song.create_audio_track(-1)` puts the track at the end even when the last track is a group or inside a group. Also: what `has_audio_input` returns there.
6. How long `snapshot` + the path scan take on a 200-track set with many scenes (M1).
7. How many undo steps one insert creates (`create_audio_track`, `create_audio_clip`, warping, looping).
8. Whether LOM ids stay stable across a set reload (minor 6).

---
## Author response (Dev B), leader rulings applied

| Finding | Status |
|---|---|
| **B1** path mismatch | **Fixed.** `samePath()` in lom.js: NFC equality, or the same ASCII `/<drop_id>/` folder. READBACK_MISMATCH on a placed clip → stored `200 placed` with actual values + `readback_mismatch`. Tests: lom NFD dedupe, ingest non-ASCII title + NFD path (index lost → duplicate), READBACK_MISMATCH stored. Spike S7 records Live's exact `file_path` for a non-ASCII name. |
| **M1** snapshot cost / late insert | **Fixed.** Snapshot = one `arrangement_clips` get per track (no slots, no names); scan from the newest track, one get per clip. Spike S6 times both on the set. Node sends `expires_at` (lom.js refuses to start mutating after it: EXPIRED) and `abort <id>` on timeout (new patcher route); Node waits timeout + 5 s grace. |
| **M2** stuck queue | **Fixed.** Task body try/catch; the job answers once (`EXEC_CRASHED`) and the queue always drains. Test. |
| **M3** B4 deletions | **Argued (leader):** not in this PR; #126 after merge. |
| m1 phone X-Drop-At | Fixed (always playhead). Test. |
| m2 month folder | Fixed: from the uuidv7 timestamp (`other` for non-v7). Test. |
| m3 WAV rewrite | Fixed: skipped when the file exists with the same size. Test (same inode). |
| m4 1 h recording | Fixed: `RECORDING_TOO_LONG` (added to the contract table). Test. |
| m5 Session recording false alarm | Fixed by M1: session slots are no longer in the snapshot. Test. |
| m6 reuse_track trusts the name | Fixed: also needs colour `RED_RGB` or `color_index` 14. Test (named but not red → new track). |
| m7 readback skipped on WARP_STUCK | Documented (here): `others_unchanged` is reported on WARP_STUCK but does not raise TRACKS_CHANGED; WARP_STUCK is the louder message. |
| m8 `live: null` | Fixed: one line in the contract. |
| m9 placed without track/bar | Fixed: `LIVE_ERROR` with detail. Test. |
| m10 test gaps | Fixed: READBACK_MISMATCH, afconvert on a `.part` file, lom-level reuse_track fallback (foreign id, not red). |
| nit ACAO null | Fixed: never sent; OPTIONS without Origin is 403. |
| nit TOO_LONG untrimmed | Fixed (leader): trimmed length. Test (5:10 with 15 s lead). |
| nit `.part` cleanup | Fixed: removed on server start. Test. |

Also: device tests now use ephemeral ports (they clashed with the extension e2e on 47893 on one machine), and `startFakeDevice` clears its timer when the port is taken (that left a hung test process).
