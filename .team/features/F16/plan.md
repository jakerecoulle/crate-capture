# F16 plan: sync folder (R6)

Binding: wave3-rulings F16 A1-A10. Branch `team/f16-sync`.

## Files
| File | Change |
|---|---|
| `service/src/crate_capture/sync.py` | Replace the stub (keeps `enqueue`, `backlog`, `IMPLEMENTED=True`; adds `configure`, `Syncer`) |
| `service/src/crate_capture/app.py` | **1 line**: `sync.configure(self)` in `after_delivery`, before `sync.enqueue` (A2) |
| `service/src/crate_capture/config.py` | **1 line**: `sync_retry_s: float = 300.0` (A10; the loader validates it as a tunable >= 0) |
| `scoring/rules.py`, `docs/confidence.md`, `tests/unit/scoring/test_rules_table.py` | 3 info-level registry rows each: `SYNC_FAILED`, `SYNC_DIR_INVALID`, `SYNC_SOURCE_MISSING` (A8 "info level in the registry"; the registry test needs code == docs == table) |
| `service/tests/unit/sync/**` | Unit + app-level tests |
| `.team/features/F16/{plan,bench}.md`, `bench_sync.py` | Plan, bench |

## Interface
```python
IMPLEMENTED = True
def configure(ctx: AppContext) -> None      # O(1) after the first call per ctx; starts the worker thread
def enqueue(capture_id: str) -> None        # O(1) deque append + notify; no I/O, no DB, never raises
def backlog(conn, cfg) -> int               # unchanged: sync_dir None -> 0, else count(synced_at IS NULL)
def current() -> Syncer | None              # tests / bench
class Syncer:
    tick() -> float                         # scan if due, drain the queue; returns seconds to next scan
    sync_capture(capture_id) -> Outcome     # OK | SKIPPED | DIR_INVALID | FAILED | SOURCE_MISSING
    kick(rescan=False); stop()
```

## Data flow
`after_delivery` -> `configure(ctx)` (starts a daemon thread for this ctx once; a new ctx replaces the old worker) -> `enqueue(id)` -> worker:
1. **Scan** at start and every `sync_retry_s` (floor 1 s): `SELECT capture_id ... WHERE synced_at IS NULL AND state IN (delivering, inserted, inboxed, dismissed, insert_failed)` ORDER BY created_at -> FIFO queue (dedup set). This is the restart recovery and the retry (A3 order kept).
2. **Per capture** (no DB lock held while copying):
   - first wait for a quiet pipeline (added after the bench): 0.5 s since the last delivery and no capture in `received`/`analyzing`, capped at 60 s. This happens before any file or DB work.
   - root check: `sync_dir.is_dir()` (follows symlinks; broken link = absent), not equal to / inside / containing the library (resolved) -> else `SYNC_DIR_INVALID`, stop the pass, queue cleared (the next scan refills it). **Never mkdir the root** (A4); `YYYY`, `MM`, `<id>` created one level at a time with `mkdir(exist_ok=True)` (no `parents=True`).
   - dest = `sync_dir/<YYYY>/<MM>/<id>` from the library dir's last 3 parts (same layout), validated by regex (no traversal).
   - sweep our stale tmp files in `<id>/` (pattern `.<name>.<pid>.<hex>.tmp`).
   - files in A1 order: `clip.wav`?, `buffer.wav`, `analysis-*.json`? (sorted by n), `meta.json` last. Required: `buffer.wav`, `meta.json`; missing -> `SYNC_SOURCE_MISSING`.
   - per file: if dest exists with the same size and sha -> skip (no rewrite). Else stream 1 MiB chunks into `.<name>.<pid>.<hex>.tmp` hashing the source; fsync (failure logged, not fatal); re-read tmp and compare sha (A9); source stat unchanged during copy; `buffer.wav` sha must equal `captures.sha256`; then `os.replace`. Any mismatch: tmp removed, `SYNC_FAILED`.
   - all files ok -> one short tx: `synced_at = now` if still NULL.
3. **Errors** (A8): coalesced rows in `errors` (one row per code, count++), info level, log WARNING at most once per hour per code. `SYNC_SOURCE_MISSING`: give up after 3 passes (in-memory), stays in the backlog (A6).

## Edge cases
Root absent/file/broken symlink/unwritable; root vanishes mid-copy (mkdir without parents fails -> DIR_INVALID); ENOSPC/EIO -> tmp removed; dest differs -> atomically replaced; store closed at shutdown -> worker exits quietly; sync_dir None -> configure is a no-op, no thread. Changing sync_dir does not re-copy (A5); deleted dest not re-copied (A7).

## Known limits (report)
- Startup: the lifespan calls `sync.kick_backlog(ctx)` (the leader allowed a second app.py line). This starts the worker, and its first scan drains the backlog left by an earlier run without waiting for a new capture. The thread is a daemon, so it never blocks shutdown.
- An unmounted volume's empty mount-point dir is indistinguishable (A4: no sentinel).
- No `SYNC_STALE` warning (needs health.py): follow-up.

## Tests (`tests/unit/sync/`)
S01 S02 S03 S04 S05 S06 S08(sparse 64 MB, RSS) S09 S10 S11 S12 S13 S14 S16 S17 S19 S21 S22 S23 S24 S30 S31 S32 S33 S40 S41 S42 S50 S51 S52 S54 S55 S56 S57 S60 S63 S64 S70 S71 S72 S75 S81 S83, X01 (existing F6 tests).

## Bench (`bench.md`)
`bench_sync.py`: 20 captures through the real app + stub pipeline, upload -> delivering latency with sync off / on (present) / on (absent), interleaved; copy of 20 captures to a temp dir (time, MB/s, sha); outage: absent for 20 -> folder appears -> kick -> all copied, sha match.
