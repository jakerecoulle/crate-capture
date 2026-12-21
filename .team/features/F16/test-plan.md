# F16 test plan: sync folder (R6 copy-out)

Written from the spec (charter R6, decisions Q10/Q14: "off the critical path = sync never delays track insertion", "every acknowledged capture eventually reaches the sync folder"; §6 F16; library layout in §2) and the merged stub `sync.py`, `config.sync_dir`, `captures.synced_at`, `/status.sync_backlog`, `AppContext.after_delivery` before F16 code. Author: assurance. Date 2026-12-21.

R6 is low priority, but F16 has two properties that matter more than the feature: (a) it must **never** slow or break insertion, and (b) it must **never** claim a copy exists when it does not (`synced_at` set, nothing in the folder: the user later trusts a backup that is not there). Silent wrong data here is the sync equivalent of a wrong green.

## Legend

- **Kind**: `unit` (tmp dirs, injected clock), `integ` (real app + real SQLite + tmp dirs), `e2e` (several features), `manual`.
- **Where**: `CI` = every PR, ubuntu; `local` = macOS, real iCloud / Google Drive folders, human.
- **Pri**: P0 = data loss, false "synced", blocking insertion, writing into the library. P1 = correctness. P2 = polish.
- **Tools**: tmp `sync_dir` that can be removed, made read-only, replaced by a file or a symlink; a fake clock for the 5 min retry; fault injection on `os.replace`, `fsync`, `shutil.copyfileobj` (disk full, EIO); a latency meter (time from upload response to insert event); `sha256` of every copied file.
- **What is copied** is not fully pinned by the spec (A1). Tests refer to "the capture files": `clip.wav`, `buffer.wav`, `meta.json`, every `analysis-<n>.json`, and a small `capture.json` if the leader wants one. Adjust the list in one fixture constant.
- **Interface** (stub, to be kept): `enqueue(capture_id) -> None` (never blocks, never raises), `backlog(conn, cfg) -> int`, `IMPLEMENTED`. F16 also needs to be started/stopped and handed the store and library (A2).

## R1/R6: where F16 can lie, lose data or hurt insertion

| # | Risk | Cases |
|---|---|---|
| R6-1 | **False synced.** `synced_at` set before the copy is verified, set on a partial copy, or set when the destination is a phantom directory | S01-S09 |
| R6-2 | **Phantom sync dir.** Folder absent (cloud app not running / drive unmounted). A `mkdir -p sync_dir` creates the path on the **local** disk (e.g. `/Volumes/Backup/...` on the boot volume) and the user believes the backup is on the drive | S10-S15 |
| R6-3 | **Sync delays insertion.** Copy of a 50 MB buffer on the event loop, in the pipeline thread, under the DB lock or inside `after_delivery`; a slow or hung cloud folder blocks the service | S20-S27 |
| R6-4 | **Writes into the library** (marker files, `.synced`, temp files, chmod) or deletes the originals | S30-S33 |
| R6-5 | **Half-written files visible to the cloud client**, uploaded as truncated | S40-S44 |
| R6-6 | **A capture never copied**: lost on restart, on enqueue while down, after a failed attempt, when the folder was absent for 20 captures | S50-S58 |
| R6-7 | **Silent persistent failure.** Folder stays absent for days and the only trace is a counter | S60-S64 |
| R6-8 | **Corrupt or stale destination**: a leftover different file at the destination is taken as already synced | S70-S75 |

## A. Copy correctness (R6-1, R6-5)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S01 | One delivered capture, folder present | after the worker runs: `sync_dir/YYYY/MM/<capture_id>/` holds every capture file; every sha256 equals the library's; `synced_at` set; `sync_backlog` 0 | integ CI | P0 |
| S02 | Date folders come from the **capture's** `captured_at`/library dir (UTC vs local at midnight), identical to the library layout `YYYY/MM/<id>` | same relative path as the library dir | unit CI | P1 |
| S03 | Destination written via tmp + `os.replace`; final file has the right name only when complete | verified with fault injection at each step | unit CI | P0 |
| S04 | **Verify before marking**: re-read the destination (or hash while copying and compare to the source hash and, for a cloud folder, re-open) and compare to the **recorded** sha256 (`captures.sha256` for `buffer.wav`; computed for others) | mismatch -> not synced, retried, error recorded | unit CI | P0 |
| S05 | Corrupt the copy in flight (inject a flipped byte) | detected; destination removed; `synced_at` stays NULL | unit CI | P0 |
| S06 | Source changed during the copy (`analysis-1.json` rewritten) | the copy is retried; no mixed content | unit CI | P1 |
| S07 | `synced_at` is committed only after every file and the directory entry are in place | kill the service between the last rename and the DB write -> next run sees all files, verifies, then sets `synced_at` (idempotent) | integ CI | P0 |
| S08 | Zero-byte, 1-byte, 256 MB files | all copied byte-exact; 256 MB not read into RAM (peak RSS delta < 50 MB) | unit CI (large `slow`-free via sparse file) | P1 |
| S09 | Names with unusual characters are safe: capture id is uuidv7 (hex and `-`), but the code must not use the title; no path traversal from meta (`../`) | files only under `sync_dir/YYYY/MM/<id>/` | unit CI | P0 |

## B. Folder absent, unmounted, wrong (R6-2, R6-6)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S10 | `sync_dir` does not exist | **not created**; nothing written anywhere outside the library/state; `synced_at` NULL; backlog counts the capture | unit CI | P0 |
| S11 | `sync_dir` parent absent (`/Volumes/Backup/crate` and `/Volumes/Backup` missing) | same; no `mkdir -p` of any ancestor | unit CI | P0 |
| S12 | `sync_dir` exists but is a regular file | not synced, error `SYNC_DIR_INVALID` recorded, nothing overwritten | unit CI | P0 |
| S13 | `sync_dir` is a symlink to a missing target / a broken mount | treated as absent (S10) | unit CI | P1 |
| S14 | `sync_dir` is not writable (chmod 555) / permission denied on `YYYY` | not synced, error recorded, original untouched; retry later | unit CI (skip root) | P0 |
| S15 | `sync_dir` is an empty mount-point directory of an unmounted volume (exists, on the boot disk) | not detectable by path alone. Detect by a marker (`.crate-capture-sync` file the user creates, A4) or by `st_dev` change since first success; otherwise documented. Test the chosen guard | unit CI | P0 |
| S16 | `sync_dir` equals the library, is inside it, or contains it (also through symlinks, case-insensitive APFS) | rejected at start with a clear config error (like the iCloud check on the library); nothing copied | unit CI | P0 |
| S17 | `sync_dir` relative / `~` / empty / unset | unset = feature off (backlog 0, no thread); relative = ConfigError (existing loader) | unit CI | P1 |
| S18 | `sync_dir` inside iCloud Drive or Google Drive path (allowed: the charter wants this) | works; the library inside iCloud is still refused | unit CI | P1 |
| S19 | `sync_dir` changed in `config.toml` between runs | previously synced captures are **not** re-copied to the new folder by default; new ones go to the new folder; documented (A5) | integ CI | P1 |

## C. Not on the critical path (R6-3)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S20 | **Spec case:** folder absent for 20 captures; measure upload -> insert event latency with sync off vs with an absent folder | median and p95 within 5% (10 runs, interleaved) | integ CI | P0 |
| S21 | Folder present and **slow** (copy sleeps 5 s per file) | insert latency unchanged within 5%; `/health` and `POST /captures` stay responsive | integ CI | P0 |
| S22 | Folder **hangs** (a blocking call that never returns, e.g. FUSE stall; simulate with a blocked fake `copy`) | no thread of the pipeline, event loop or DB writer waits on it; `/ready` stays ok; shutdown completes within 10 s even with the worker stuck (daemon) | integ CI | P0 |
| S23 | `enqueue` called from `after_delivery` | returns in < 5 ms, does no file I/O, takes no DB lock, never raises (even with a bad id, closed DB, `sync_dir` None) | unit CI | P0 |
| S24 | 50 captures enqueued in a burst | one worker, bounded memory, FIFO; no thread per capture | unit CI | P1 |
| S25 | A copy in progress while a new capture's analysis runs | no lock contention: DB reads for status/ingest not blocked (the copy holds no transaction) | integ CI | P0 |
| S26 | CPU/IO courtesy: copy in chunks (<= 1 MiB), `nice` or sleep between files so Live's audio is not starved | measured: audio-thread dropouts none (manual) | manual local | P1 |
| S27 | Backlog of 500 captures after weeks offline | drained gradually, rate-limited; ingest latency unaffected | integ CI | P1 |

## D. The library is never written (R6-4)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S30 | Snapshot of the library tree (names, sizes, mtimes, modes) before and after a full sync | identical | integ CI | P0 |
| S31 | Library made read-only (chmod -R a-w) | sync still works (reads only) | integ CI | P0 |
| S32 | Sync of every state: inserted, inboxed, dismissed, insert_failed, analysis_failed, SILENT_CAPTURE, BUFFER_UNREADABLE (no clip, broken buffer) | each copies the files that exist; a missing optional file (no `clip.wav`) does not block the rest and is not reported as success for a file that was supposed to exist | integ CI | P0 |
| S33 | Source removed by the user after delivery, before sync | the capture is reported `SYNC_SOURCE_MISSING` (error, loud), not marked synced, not retried forever (A6) | unit CI | P1 |

## E. Atomicity and visibility (R6-5)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S40 | Temp file naming: hidden, same directory, unique per process (`.<name>.<pid>.<rand>.tmp`), so a cloud client ignoring dotfiles does not upload partials, and rename is atomic on the same volume | verified from the directory listing during a paused copy | unit CI | P0 |
| S41 | `kill -9` mid-copy; restart | leftover tmp files in `sync_dir` removed on the next pass (only ours, by pattern); copy finished; no duplicate directories | integ CI | P0 |
| S42 | Copy is two-phase per capture: files first, a small `capture.json` (or `meta.json`) **last**, so a reader treats a directory without it as incomplete | order asserted | unit CI | P1 |
| S43 | Directory fsync not required on cloud folders; fsync of files done where supported; failure to fsync is not fatal but logged | as stated | unit CI | P2 |
| S44 | Two service instances (the single-instance lock stops it) | second exits; no double copy | integ CI | P1 |

## F. Retry, restart, completeness (R6-6)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S50 | Folder absent; 20 captures; then folder appears; wait one retry interval (fake clock 5 min) | all 20 copied, all checksums equal, backlog 0, FIFO | integ CI | P0 |
| S51 | Retry every 5 min (config `sync_retry_s`): after a failure, no retry before 5 min, one pass at 5 min; not a tight loop | verified with the fake clock; at most 1 attempt per capture per interval | unit CI | P0 |
| S52 | Service restart with unsynced captures from before (including ones whose enqueue happened pre-restart) | on start, a scan of `synced_at IS NULL` re-enqueues everything (the in-memory queue is only a cache) | integ CI | P0 |
| S54 | Failure then success: `synced_at` set once; error marker cleared | as stated | integ CI | P1 |
| S55 | Order and idempotence: running the pass twice copies once; the second pass recognizes identical files (size + sha) and sets `synced_at` without rewriting | no rewrite (mtime unchanged) | unit CI | P1 |
| S56 | A capture that fails for a **permanent** reason (a single file unreadable EIO) does not starve the others: per-capture back-off, the rest proceed | others synced | unit CI | P0 |
| S57 | Disk full at the destination (ENOSPC injected) | tmp removed, capture stays unsynced, error `SYNC_FAILED` with the reason, retried later | unit CI | P0 |
| S58 | A capture is not marked synced while it is still `received`/`analyzing` (nothing delivered yet) | `enqueue` is only called after delivery; the scan in S52 selects only post-delivery states or copies `buffer.wav` + `meta.json` early (A1) | integ CI | P1 |

## G. Visibility of failure (R6-7)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S60 | Folder absent for more than 1 h | `/status.sync_backlog` > 0 **and** a `SYNC_FAILED` error (one row, count incrementing, not one per capture per retry) in `last_errors`; log WARNING once per hour, not per retry | integ CI | P0 |
| S61 | Backlog older than 24 h | `/status.warnings` contains `SYNC_STALE` (or similar); the popup can show it (F9, follow-up) | integ CI | P1 |
| S62 | Folder returns | error marker clears; backlog 0 | integ CI | P1 |
| S63 | `/status.sync_backlog` equals the real count of unsynced delivered captures at all times (stub reported it honestly; keep that) | equal, also with `sync_dir` unset (0) | integ CI | P0 |
| S64 | Unset `sync_dir`: no thread, no log noise, `IMPLEMENTED` semantics: `/status.warnings` has no `SYNC_NOT_IMPLEMENTED` once F16 lands | as stated | integ CI | P1 |

## H. Destination already contains something (R6-8)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S70 | `<id>/clip.wav` already there, identical sha | counted as synced, not rewritten | unit CI | P1 |
| S71 | `<id>/clip.wav` already there, **different** content (older truncated copy, a cloud "conflict" copy) | replaced atomically via tmp + rename; the old one is not kept as the "synced" file; logged | unit CI | P0 |
| S72 | A cloud-client conflict file appears next to ours (`clip (1).wav`) | ignored, not deleted, not mistaken for ours | unit CI | P2 |
| S73 | The user deleted the synced folder after sync | not re-copied (synced is final), documented; `crate-capture sync --force`/a CLI to re-copy is a follow-up (A7) | integ CI | P2 |
| S75 | Destination file is read-only or immutable | recorded as `SYNC_FAILED`, the others continue | unit CI | P1 |

## I. Config and contract

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| S80 | `config.toml` `sync_dir = "~/Google Drive/crate"` | expanded against `HOME` (existing loader), absolute | unit CI | P1 |
| S81 | Interface kept: `enqueue(capture_id)`, `backlog(conn, cfg)`, `IMPLEMENTED = True`; `app.py` and `health.py` unchanged | as stated | unit CI | P0 |
| S82 | `capture.v1.synced_at` serialized as ISO time; null until synced | schema valid | integ CI | P1 |
| S83 | `sync_retry_s` configurable, validated like other tunables (number >= 0) | as stated | unit CI | P2 |
| S84 | Logs contain capture id, file name, byte counts; never audio or full meta | as stated | unit CI | P2 |

## Cross-feature checks

| ID | Neighbour | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|---|
| X01 | F6 | Stub's tests for `/status.sync_backlog` still pass | pass | integ CI | P0 |
| X02 | F12 | Real pipeline emits events with sync enabled and the folder absent: insert latency (T90 shape) within 5% | within 5% | e2e CI | P0 |
| X03 | F12 | `after_delivery` fires `enqueue` after the commit for green, yellow and red; `analysis_failed` captures sync too | all synced | e2e CI | P0 |
| X04 | F6 | `kill -9` the service during a copy with 5 captures pending; restart | exactly the same 5 end synced; no duplicate; no stray tmp | e2e CI | P0 |
| X05 | F15 | `install.sh` refuses a library under `~/Music/library`; `sync_dir` there is accepted | as stated | integ local | P1 |
| X06 | F19 | I1 chaos still holds with sync enabled (state machine unchanged by sync) | same final states | e2e CI | P1 |
| X07 | Real cloud folder | Google Drive desktop / iCloud Drive: 5 captures appear, open and play in the cloud app; no partial files seen by the web client | seen | manual local | P1 |

## Open questions for the leader

1. **A1 (what to copy, and when).** The spec says "the capture" and Q14 says "WAV + metadata". **Suggest** `clip.wav`, `buffer.wav` (the whole ring buffer is R2 data and the biggest value), `meta.json`, all `analysis-<n>.json`, in that order; `meta.json` last as the completion marker. Copy after delivery (post-analysis) only; a capture stuck in analysis still has `buffer.wav` safe locally. Alternative: copy `buffer.wav` right after ingest so a failed analysis still has a cloud copy. Tests S32/S58 follow your choice.
2. **A2 (how F16 gets the store and library).** The stub `enqueue(capture_id)` has no context, and F16 owns only `sync.py` + tests. **Suggest** F16 starts lazily on first `enqueue` using a module-level `configure(ctx)` called from `AppContext.after_delivery` (one line in F6's `app.py`, the leader's call) or reads `request.app.state`-free config via `load_config()`; the second option cannot reach the test's tmp store. Needs a one-line `sync.start(ctx)`/`sync.stop()` in `app.py` lifespan. Without it S52 (restart scan), S22 (shutdown) and S60 (error recording) cannot be implemented.
3. **A3 (insertion vs sync order).** `after_delivery` calls `sync.enqueue` after the alert. Fine. **Suggest** keep and assert in S23 that `enqueue` is O(1).
4. **A4 (unmounted volume guard, S15).** Existence of the directory alone cannot distinguish an unmounted mount-point from a real folder. **Suggest** require a sentinel file named `.crate-capture-sync` that `crate-capture` creates **only** when the folder exists and the user runs `crate-capture sync --init` (or the first time the folder is present and empty-or-sentinel-less, prompt in the log). If the sentinel is missing, do not copy and record `SYNC_DIR_NOT_INITIALISED`. This costs the user one command; the alternative is to accept the risk and document it. R6 is low priority, so the leader may defer; then S15 becomes a documented limitation.
5. **A5 (sync_dir changed).** **Suggest** keep it simple: `synced_at` means "synced to the configured folder at that time"; changing the folder does not re-copy. Without a schema change F16 cannot store the target; document it. A `crate-capture sync --resync` is a follow-up.
6. **A6 (source missing).** **Suggest** a source file missing at copy time is `SYNC_SOURCE_MISSING` (error), the capture is not marked synced, and retries stop after 3 passes (the original is gone; nothing more to do). It stays in the backlog count so the user can see it.
7. **A7 (re-copy a deleted folder).** Out of scope v1; follow-up.
8. **A8 (error surface).** **Suggest** use the `errors` table with codes `SYNC_FAILED`, `SYNC_DIR_INVALID`, `SYNC_SOURCE_MISSING`, coalesced by code (the table already does that), and add them to the registry doc as `info` (they never change a capture's level). Charter R1 does not apply to R6, so no notification; but they must appear in `/status.last_errors`. Alert fatigue note: not through F13.
9. **A9 (checksum for non-buffer files).** `captures.sha256` covers `buffer.wav` only. **Suggest** hash source files while copying and compare with the destination re-read; no new DB column.
10. **A10 (config key names).** `sync_dir` exists. **Suggest** add `sync_retry_s` (default 300). The loader's `_TUNABLE` list is built from `Config` fields, so this is a one-line field in `config.py` (F6 file); the leader decides who edits it. Without it S51 uses a constant and the fake clock only.
