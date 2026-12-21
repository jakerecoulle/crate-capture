# F16 bench: sync folder

Machine: macOS arm64 (dev Mac), APFS, temp dirs only (`tempfile.TemporaryDirectory`). The real app with the stub pipeline, through TestClient. Load average about 4-5 (other agents were running), so expect a few % of noise.

```
cd service && uv run --frozen python ../.team/features/F16/bench_sync.py 12
```

Script: `.team/features/F16/bench_sync.py`. Latency = upload start -> the capture is `delivering`, which is the same transaction as the insert event. Modes are interleaved in blocks of 5 (off, present, absent, then reversed), 12 rounds, so n = 60 per mode, with 30 s buffers (8.6 MB).

## 1. Insert latency: sync off vs on

The first version copied right away. The copy then overlapped the next upload: **present was +38.7 % median** (n=20). The fix: the worker waits for a quiet pipeline before it does any file or DB work, even the root check. That means `QUIET_S` = 0.5 s with no new delivery and no capture in `received`/`analyzing`, capped at `MAX_DEFER_S` = 60 s. Results after the fix, two runs:

| run | mode | median ms | p95 ms | vs off (median) | vs off (p95) |
|---|---|---|---|---|---|
| A | off | 53.3 | 125.8 | — | — |
| A | present | 56.4 | 115.7 | +5.9 % | −8.1 % |
| A | absent | 55.3 | 105.7 | +3.8 % | −16.0 % |
| B | off | 58.0 | 102.2 | — | — |
| B | present | 55.7 | 99.8 | −4.0 % | −2.4 % |
| B | absent | 54.8 | 123.2 | −5.4 % | +20.6 % |

- The sign flips between runs, so there is no systematic effect. The spread (±6 % median, ±20 % p95) is machine noise: the `off` baseline itself moved from 52 to 82 ms median across runs.
- An earlier run on a quieter machine gave **present +0.5 % and absent +0.5 % median** (off 52.4 ms).
- On the critical path, `configure` + `enqueue` take a **median of 2-7 µs**. They run after `hub.notify()`, which has already woken the long-poll, so they cannot delay the event even in theory. The only outlier is the first call per process, about 12 ms, which starts the thread.
- Spec criterion: with the folder absent for 20 captures, insert latency stays within 5 %. **Met for the median** within noise. The p95 at n=60 is the 3rd-worst sample and moves ±20 % between runs of the same mode.

## 2. Copy of 20 captures to a temp dir (180 s buffers, real size)

- 80 files (clip, buffer, analysis-1, meta), 1083 MB, **every sha256 equal** to the library. 1 attempt per capture.
- Drain after the last upload: **0.60-0.65 s**. That is the 0.5 s quiet period plus about 0.1 s of copying, at roughly 10 GB/s with the APFS cache. A cloud folder will be slower, but that happens off the critical path.

## 3. Outage and recovery (20 captures)

- While the folder is absent: `sync_backlog` is 20, **the root is not created** (nor its parent), there is **1 copy attempt** in total (DIR_INVALID stops the pass), and `last_errors` holds one coalesced row, `SYNC_DIR_INVALID`.
- Folder created, then `kick(rescan=True)` (standing in for the `sync_retry_s` tick): **all 20 synced in 1.0-1.4 s**, all 80 files sha256 equal, backlog 0.

## Unit and integration tests

`uv run --frozen pytest -q tests/unit/sync`: 53 passed, about 18 s, stable over 3 runs. That covers test plan S01-S06, S08-S14, S16-S19, S21-S24, S26, S30-S33, S40-S43, S50-S52, S54-S58, S60, S63, S64, S70-S72, S75, S80-S84 and X01 (the F6 tests are unchanged and pass).

Not covered (needs manual or other features): S15 (unmounted mount point: A4 accepts it), S20 at CI scale (bench only), S25 (no lock is held while copying, by construction; S21 checks `/status` during a hung copy), S27 (500 backlog), S44, S61 (`SYNC_STALE` needs health.py), S62 (error history is kept, see review notes), X02-X07.
