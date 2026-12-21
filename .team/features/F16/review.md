# F16 review: sync folder (PR #101, `team/f16-sync` @ a7e60fe)

Reviewer: peer developer. Date 2026-12-21.

**Verdict: APPROVE** (two should-fix items below; neither loses data or delays insertion).

Ran: `uv run --frozen pytest -q` 1402 passed (203 s); `ruff check` clean; `ruff format --check` clean.
Probe: a symlinked `sync_dir/2026` (see S1) writes outside the sync folder, confirmed.

## Checklist

| Check | Result | Where |
|---|---|---|
| R1: root never created | OK. `is_dir()` check, then `mkdir(exist_ok=True)` one level at a time with no `parents`, and FileNotFoundError becomes DIR_INVALID if the root vanishes mid-pass | sync.py:361, 439-447 |
| R1: never write outside sync_dir | **Partial**: ids and YYYY/MM are regex-validated, so no traversal through names. A symlinked subdir is followed (S1) | sync.py:406-417, 442-449 |
| R1: never overwrite/delete user files | OK. The tmp is opened with `xb` (O_EXCL, never follows a planted link). The sweep only removes our tmp pattern inside `<id>/`. A non-folder at `YYYY` gives FAILED, not an overwrite. A corrupt library buffer never replaces a good dest (sha gate before replace) | sync.py:453-457, 485, 497-501 |
| meta.json last | OK. A1 order; SOURCE_MISSING mid-copy leaves a folder without meta.json, which reads as incomplete | sync.py:427-435 |
| Hash on copy + re-read | OK. Hashed while streaming, tmp re-read, buffer checked against `captures.sha256`, source stat unchanged | sync.py:494-500 |
| SOURCE_MISSING stops at 3 | OK. In-memory and per Syncer, so a restart allows 3 more (acceptable). Tested | sync.py:290, 304, 370-373 |
| Retry storm | Mostly OK. DIR_INVALID clears the pass, and errors are coalesced to one row per code. See S2 and N1 | sync.py:268-272 |
| Startup drain vs live | OK. One worker thread plus the `_queued` dedup set, and `synced_at IS NULL` is rechecked per capture and in the UPDATE, so the same Syncer never copies one capture twice at once. See N2 for the ctx-replacement case | sync.py:214-220, 302, 321-325 |
| Unicode / long names | N/A. No user-supplied names are used, only uuid + YYYY/MM | sync.py:60-62 |
| Quiet wait starvation | OK. Capped at `MAX_DEFER_S`=60 s per capture, and tested. Under constant load a 500-capture backlog drains at about 1 per minute (slow, but it progresses) | sync.py:347-355 |
| app.py minimal | OK. 2 lines (`configure` in after_delivery, `kick_backlog` in lifespan); the second was allowed by the leader | app.py:116, 201 |

## Blocking

None.

## Should fix

**S1. A symlinked subfolder in sync_dir redirects writes outside it.** sync.py:442-449. `Path.mkdir(exist_ok=True)` followed by `is_dir()` both follow symlinks. Scenario: `sync_dir/2026 -> /Users/x/Documents` (made by the user or a sync tool). Then `Documents/12/<id>/buffer.wav…` is created and `_sweep_tmp` runs there too. I reproduced this with `_make_dirs` in a scratch dir. Fix: after each `mkdir`, `if d.is_symlink(): raise SyncError(FAILED, …)`. Add a test that makes `YYYY` a symlink to an outside dir and asserts that the outside dir stays empty.

**S2. Unwritable root gives one FAILED per queued capture per pass, not one DIR_INVALID.** sync.py:319-320, 444-447. With `chmod 555 sync_dir` (or a read-only mount), `mkdir YYYY` raises PermissionError, which becomes FAILED. The pass does not stop, so a 500-capture backlog makes 500 attempts, 500 error transactions and 500 `_pipeline_busy` polls every `sync_retry_s`. It is bounded by the interval, but it is wasted work while the root is unusable, which is the A4 case. Fix: in `_make_dirs`, a PermissionError/OSError at the first level (`root/YYYY`) raises DIR_INVALID, so the pass stops as it does for an absent root. Update `test_s14_unwritable_root` to expect DIR_INVALID.

## Nits

- **N1.** sync.py:236-243, 259-261. If `_scan` raises a non-"closed" OperationalError (for example "database is locked"), `_next_scan` is not advanced. The worker rescans every 1 s and writes a `log.exception` each time until the error clears. Advance `_next_scan` before `_scan()` or in a `finally`.
- **N2.** sync.py:115-117. `configure` with a new ctx calls `cur.stop()` without join. The old thread can still be mid-copy while the new Syncer copies the same capture into the same `<id>/` (same pid), and its `_sweep_tmp` deletes the old worker's tmp. The result is a FAILED, not corruption. This happens only in tests or with several app instances; a short `stop(timeout=…)` would close it.
- **N3.** sync.py:291. `_scan` goes through `enqueue`, which updates `_last_enqueue`, so every scan makes the first copy wait `quiet_s` as if a delivery had happened. It is harmless, but it makes "last delivery" mean "last delivery or scan". Append directly in `_scan`.
- **N4.** sync.py:187 uses `time.monotonic` while `tick` uses the injectable `self._mono`. The quiet wait therefore can't be driven by the fake clock (the current tests use real sleeps).
- **N5.** sync.py:365. The overlap check is case-sensitive. On default APFS, `~/Music/Crate` and `~/music/crate` resolve differently but are the same folder (test plan S16 mentions this). Compare with `os.path.samefile` or `casefold()`.
- **N6.** sync.py:478-501. On a re-copy where the destination already holds meta.json from an earlier run, earlier files are replaced while meta.json is still present, so for a moment the folder looks complete. This only happens after a crash between the copy and the DB mark with changed sources, which is rare.
- **N7.** `backlog()` (sync.py:157-161) counts `received`/`analyzing` captures too, so `/status.sync_backlog` is briefly >0 during every analysis. That matches the stub's semantics, so I left it unchanged; worth one doc line.

## Author response
- **S1 fixed.** The root is resolved once; a symlinked root is allowed (`test_s1_symlinked_root_allowed`). Any symlinked `YYYY`/`MM`/`<id>` component, or one that resolves outside the resolved root, is SYNC_DIR_INVALID and nothing is written (`test_s1_symlink_below_root_refused[0-2]`).
- **S2 fixed.** An unwritable root is SYNC_DIR_INVALID from the root check: 1 attempt and 1 error row per pass, never a SYNC_FAILED (`test_s14_unwritable_root`).
