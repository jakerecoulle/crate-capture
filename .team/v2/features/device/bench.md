# Device bench (2026-12-29, M-series Mac, Node 24)

`node device/test/bench_drop.mjs` — real HTTP POST through `fake_device` (real server, ingest, trim, lom.js on FakeLive), 48 k / 24-bit stereo, 1 s of silence each side:

| Drop | Size | trim | POST → placed |
|---|---|---|---|
| 10 s | 3.5 MB | 4 ms | 45 ms |
| 60 s | 17.9 MB | 3 ms | 49 ms |
| 298 s (max) | 86.4 MB | 5 ms | 125 ms |

Head trim measured 950 ms on every row (1 s silence − 50 ms pad): correct.
Live time is not in these numbers: the spike (S3) measures `create_audio_clip` for a 3-min file in Live.

Stub max-api smoke run of `node_main.mjs`: panel renders the 4 rows; with port 47823 taken (the v1 Python service was listening) the device shows "Already running on another track — remove this one." — the v1 service must be stopped before v2 runs (B4: retire `service/`).
