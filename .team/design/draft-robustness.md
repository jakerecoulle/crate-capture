# Draft: robustness lens

Author: architect (robustness: failure modes, operability, observability, restarts, data safety, rollback)
Date: 2026-12-20. Round 1.

Inputs read: `.team/charter.md`, `.team/inputs/design-doc.md`, `.team/design/spike-deps.md` (another architect's dependency spike; I agree with it and build on it).

---

## 0. Invariants this design guarantees

The design is built around five invariants. Every component and test below exists to keep one of them true.

- **I1 No lost capture.** Once the user presses "out", the capture ends in exactly one of these states: (a) a track in Live, (b) an entry in the device Inbox, (c) a dead-letter entry in the extension with a "Download WAV" button, or (d) a service `failed` record that raised an alert. The chaos test (F21) checks this after killing each process at each step.
- **I2 No silent wrong answer.** Every result is green, yellow or red, with machine-readable reason codes. Any failure (analysis crash, warp failure, capture dropouts, missing model) turns the result **red**, never "unknown-but-green". An all-red system would also pass a silent-error gate, so the CI gate checks the green fraction too (§3.5).
- **I3 Idempotent delivery.** Every message can be delivered more than once without creating two tracks. The idempotency key is native to Live: the clip's `file_path` is unique per capture.
- **I4 Write-once data.** Audio and raw metadata are written atomically (temp, fsync, rename) and never modified or moved. The SQLite DB is an index that can be rebuilt from the library folder.
- **I5 Every failure is visible from one place.** `crate-capture doctor` and the `/v1/status` endpoint report the health of all three parts. Every log line carries `capture_id`.

## 1. Approach

- **Durable handoffs, at-least-once delivery.** Each hop has a persistent queue on the sending side. The extension keeps an IndexedDB outbox; the service has an SQLite job table and an event outbox with sequence numbers. The device replays from a cursor and acks each event after applying it. A peer that is down only delays work; it never drops it (R9).
- **Expensive estimators are separate from pure scoring.** `estimators/` (audio → raw signals, needs torch) is split from `confidence/` + `fusion/` (raw signals + metadata → green/yellow/red; pure Python, no audio). The R1 CI gate runs the pure function on committed raw-signal snapshots of the golden set. It is fast and deterministic, and no copyrighted audio goes in the repo.
- **Rule-based confidence with reason codes,** not a weighted score. Each yellow/red says why (e.g. `EST_OCTAVE_ONLY`, `LOW_MARGIN`). This makes it debuggable, testable in a table, and easy to calibrate threshold by threshold.
- **Device = Node brain + dumb Live actuator.** Queueing, persistence, protocol, retries and idempotency checks live in Node for Max, which is unit-testable in CI with vitest. The Live API code (`v8`/`js`) only runs a small set of verified commands and reports what it read back. Live API quirks stay in one small file that has a self-test.
- **Minimise reliance on quirky Live APIs.** The service writes a downbeat-aligned clip file, so the clip's sample 0 is beat 0. Warping then needs only `warping=1` plus one tempo marker pair, and the result is verified by reading `warp_markers` back. If verification fails, the clip still lands, marked red with `WARP_FAILED`.

## 2. Components and interfaces

### 2.1 Monorepo layout

```
crate-capture/
├── contracts/                      # NEW top-level (addition to charter layout; see Open Q1)
│   ├── schemas/                    # JSON Schema 2020-12, source of truth
│   │   ├── capture-meta.v1.json
│   │   ├── capture-record.v1.json
│   │   ├── analysis.v1.json
│   │   ├── analyze-request.v1.json
│   │   ├── ws-frame.v1.json        # oneOf hello|event|ack|ping|pong|error
│   │   ├── insert-command.v1.json
│   │   └── error.v1.json
│   ├── examples/                   # valid + invalid example payloads, used by both test suites
│   └── gen/                        # generated; CI checks they are up to date
│       ├── ts/contracts.ts         # json-schema-to-typescript
│       └── py/contracts.py         # datamodel-code-generator → pydantic v2
├── extension/                      # WXT 0.21.x + TypeScript, Chrome MV3
│   ├── wxt.config.ts               # manifest: key (stable ID), permissions, commands
│   ├── entrypoints/
│   │   ├── background.ts           # SW: commands, arm, offscreen lifecycle, outbox uploader, badge, alarms
│   │   ├── offscreen/index.html    # unlisted page → /offscreen.html (reason USER_MEDIA)
│   │   ├── offscreen/main.ts       # getUserMedia(streamId), AudioContext passthrough, worklet, WAV encode
│   │   ├── samplette.content.ts    # matches https://samplette.io/*; metadata scraper
│   │   └── popup/                  # status, outbox, needs-review, diagnostics
│   ├── public/ring-worklet.js      # AudioWorkletProcessor that owns the ring buffer
│   ├── src/
│   │   ├── outbox.ts               # IndexedDB outbox (idb), states: pending|uploading|done|dead
│   │   ├── uploader.ts             # backoff, retry classification
│   │   ├── wav.ts                  # PCM24 WAV encoder (pure)
│   │   ├── scrape.ts               # pure DOM → SampletteMeta (tested on saved pages)
│   │   ├── uuidv7.ts
│   │   └── log.ts                  # ring of last 500 log lines in chrome.storage.local
│   └── tests/{unit,e2e,fixtures/pages/*.html}
├── service/                        # Python 3.12, uv, FastAPI
│   ├── pyproject.toml              # requires-python ">=3.12,<3.13"; uv.lock committed
│   ├── src/crate_capture/
│   │   ├── app.py                  # FastAPI factory, lifespan (start worker, sync, recover)
│   │   ├── config.py               # config.toml + env; paths
│   │   ├── api/{captures.py,analyze.py,events_ws.py,health.py,review.py}
│   │   ├── store/{db.py,migrations/0001_init.sql,...,library.py}   # SQLite WAL + atomic file writer
│   │   ├── jobs/{queue.py,worker.py,recovery.py}                   # job state machine, subprocess pool
│   │   ├── audio/{io.py,region.py}  # one decode path (soundfile/soxr; ffmpeg fallback); region cut + align
│   │   ├── estimators/{beat_this.py,essentia_rhythm.py,essentia_key.py,skey.py,signals.py}
│   │   ├── confidence/{bpm.py,key.py,reasons.py,thresholds.toml}  # pure
│   │   ├── fusion/{fuse.py,agree.py,naming.py}                     # pure
│   │   ├── events/{outbox.py,hub.py,lease.py}
│   │   ├── alerts/{macos.py,ntfy.py,coalesce.py}
│   │   ├── sync/{folder_sync.py}
│   │   ├── models/{manifest.toml,fetch.py}                         # sha256-pinned model files
│   │   └── cli.py                  # crate-capture serve|doctor|reindex|fetch-models|golden|replay
│   ├── tests/{unit,contract,integration,chaos,golden}
│   └── golden/
│       ├── labels.csv              # user-supplied labels (capture_id,bpm,key,notes)
│       ├── snapshots/*.json        # raw estimator signals per golden clip (no audio)
│       └── synthetic/make_synthetic.py
├── device/                         # Max for Live (Live 12.4.16 Suite, Max 9.1.5, Node 22.18)
│   ├── src/
│   │   ├── crate-capture.maxpat    # editable patcher (JSON) source
│   │   ├── node/brain.mjs          # node.script entry: WS client, queue, persistence, protocol
│   │   ├── node/lib/{ws-client.mjs,queue.mjs,store.mjs,naming.mjs,protocol.mjs}
│   │   └── live/actuator.js        # v8 (or js ES5 fallback) object: Live API commands only
│   ├── tests/                      # vitest for node/lib; LiveAPI mock for actuator command logic
│   ├── build/freeze.md             # manual freeze checklist (Max GUI step)
│   └── release/crate-capture.amxd  # frozen build, committed via Git LFS or as a release asset (Open Q4)
├── scripts/
│   ├── install.sh  upgrade.sh  rollback.sh  uninstall.sh
│   ├── com.cratecapture.service.plist.tmpl
│   └── send_event.py               # M1 driver: push an InsertCommand to the device
├── docs/{setup.md, operations.md, api.md, confidence.md, calibration-report.md}
└── .github/workflows/{ci.yml, golden.yml, nightly-macos.yml, release.yml}
```

Note: `.gitignore` currently ignores `dist/` and `*.wav`. The frozen device therefore goes under `device/release/`, not `dist/`. Synthetic WAVs are generated, not committed.

### 2.2 Runtime paths (macOS)

| What | Path | Notes |
|---|---|---|
| Library (audio, never moved) | `~/Music/crate-capture/library/YYYY/MM/<capture_id>/` | `buffer.wav`, `region.wav`, `clip.wav` (downbeat-aligned; Live references this), `meta.json`, `analysis-<n>.json` (append-only versions) |
| App state | `~/Library/Application Support/crate-capture/` | `config.toml`, `state.sqlite` (+`-wal`), `models/`, `releases/<version>/`, `current` → symlink, `backups/`, `device-state.json` |
| Logs | `~/Library/Logs/crate-capture/` | `service.jsonl` (rotating 10 MB × 5), `service.stdout.log`, `service.stderr.log` (launchd), `device.jsonl` |
| Sync target (R6) | `config.toml: sync.dir`, e.g. `~/Music/library` | Off critical path |
| Port | `127.0.0.1:47823` | Bound to loopback only. Override in `config.toml` + extension options + device attribute |

### 2.3 HTTP API (service, `/v1`)

Common rules:
- Requests must carry `X-Crate-Client: extension/<ver>` or `device/<ver>` or `cli/<ver>`. Because this is a custom header, browsers send a CORS preflight. The service answers preflight only for `chrome-extension://<pinned id>` (the stable ID comes from the manifest `key`). This blocks drive-by POSTs from web pages to localhost.
- Errors always look like `{"error":{"code":"UPPER_SNAKE","message":"...","retryable":true|false,"details":{}}}`.
- Every response carries `X-Crate-Version` and `X-Request-Id`.

| Method / path | Purpose | Success | Errors |
|---|---|---|---|
| `POST /v1/captures` | Ingest a capture (multipart: `meta` = CaptureMeta JSON, `audio` = WAV of the whole ring buffer). Header `Idempotency-Key: <capture_id>` | `201 {capture_id, state:"received", duplicate:false}`; repeat with the same id + same sha256 → `200 {..., duplicate:true}` | `400 SCHEMA_INVALID` (no retry) · `409 ID_CONFLICT` (same id, different sha; no retry) · `413 TOO_LARGE` (>256 MB; no retry) · `422 AUDIO_SHA_MISMATCH`/`AUDIO_UNREADABLE` (retry once, then dead-letter) · `503 NOT_READY` (retry) · `507 DISK_LOW` (<2 GB free; retry) |
| `GET /v1/captures/{id}` | CaptureRecord | 200 | 404 |
| `GET /v1/captures?review=open&limit=50` | Needs-review list (yellow/red without a resolution) | 200 `{items:[CaptureRecord]}` | — |
| `POST /v1/captures/{id}/review` | `{resolution:"accepted"\|"corrected"\|"dismissed", bpm?, key?, note?}`. Corrections are stored and exported as golden-set candidates | 200 | 404, 400 |
| `POST /v1/captures/{id}/redeliver` | Put the insert command back in the outbox (e.g. after the user deleted the track) | 202 | 404 |
| `POST /v1/analyze` | AnalyzeRequest `{request_id (uuidv7), file_path (absolute), region?:{start_s,end_s}, hints?:{bpm?,key?}}`. Analyze-in-Live (R5) | `202 {request_id, state:"queued"}`; cache hit on (realpath, size, mtime, analyzer_version) → `200 {request_id, state:"done", analysis}` | `400`, `404 FILE_NOT_FOUND`, `415 UNSUPPORTED_AUDIO` |
| `GET /v1/analyses/{request_id}` | Poll fallback if the WS is down | 200 `{state, analysis?, error?}` | 404 |
| `GET /v1/health` | Liveness: the process answers | 200 `{ok:true, version}` | — |
| `GET /v1/ready` | Readiness: DB writable, library writable, models loaded + sha OK, worker alive, disk > 2 GB | 200 / 503 `{checks:{db,library,models,worker,disk}}` | — |
| `GET /v1/status` | Ops view: queue depths per state, oldest pending age, device connection + lease, last 20 errors, sync backlog, versions | 200 | — |

The service writes the WAV to `tmp/` while streaming it in, then checks sha256 against `meta.audio.sha256` and parses the WAV header (frames/rate/channels must match the meta). Only then does it fsync, rename into the library and insert the DB row in one transaction. Only after the commit does it return 201. A crash before the commit leaves only a tmp file, which is swept on startup; the extension retries with the same id.

### 2.4 Schemas (abridged; full JSON Schema in `contracts/schemas/`)

**CaptureMeta (`capture-meta.v1`)**
```json
{
  "schema": "capture-meta.v1",
  "capture_id": "01940c5e-7a3b-7c2d-9f1e-2b3c4d5e6f70",
  "created_at": "2026-12-20T23:10:04.120Z",
  "client": {"name": "extension", "version": "0.1.0"},
  "audio": {"sha256": "hex", "sample_rate": 48000, "channels": 2, "sample_format": "pcm_s24le", "frames": 5760000},
  "region": {"in_frame": 4320000, "out_frame": 5600000, "marked_with": "hotkey|popup"},
  "source": {
    "site": "samplette", "page_url": "https://samplette.io/", "youtube_id": "dQw4w9WgXcQ",
    "title": "string|null", "artist": "string|null", "year": 1972,
    "samplette_key": "D minor|null", "samplette_tempo": 85.0,
    "scraper_version": "1", "scrape_warnings": ["METADATA_DIALOG_NOT_FOUND"]
  },
  "capture_health": {"dropped_quanta": 0, "context_state_changes": 0, "buffer_filled_s": 120.0}
}
```

**AnalysisResult (`analysis.v1`)**
```json
{
  "schema": "analysis.v1",
  "analyzer_version": {"service": "0.3.0", "beat_this": "1.1.0/final0", "skey": "80d9590", "essentia": "2.1b6.dev1389", "thresholds": "2026-12-20a"},
  "audio": {"duration_s": 120.0, "active_s": 112.4, "analyzed_span": "buffer"},
  "bpm": {
    "value": 85.0, "source": "samplette|beat_this|essentia", "runner_up": 170.0,
    "confidence": "green|yellow|red", "reasons": ["EST_OCTAVE_ONLY", "META_RESOLVED"],
    "signals": {"beat_this_bpm": 84.97, "essentia_bpm_ticks": 169.9, "essentia_conf": 2.9,
                "ibi_cv": 0.021, "n_beats": 160, "downbeat_ratio": 0.25, "meta_bpm": 85.0}
  },
  "key": {
    "value": "D minor", "source": "samplette|skey|essentia", "runner_up": "F major",
    "confidence": "yellow", "reasons": ["LOW_MARGIN"],
    "signals": {"skey_top": [["D minor", 0.31], ["F major", 0.24]], "skey_margin": 0.07,
                "essentia": {"edma": ["D minor", 0.71], "temperley": ["F major", 0.66]}, "meta_key": null}
  },
  "grid": {"downbeat_s": 0.412, "beats_s": [0.412, 1.118], "beats_per_bar": 4,
           "clip_offset_s": 0.412, "warp_plan": "two_marker|per_beat"},
  "overall": "yellow",
  "display": {"track_name": "Artist - Title", "clip_name": "85 BPM · D min?", "color": "yellow"}
}
```
All times in `grid` are relative to `region.wav`.

**InsertCommand (`insert-command.v1`)**, the payload of `capture.ready` events:
```json
{
  "capture_id": "…", "file_path": "/Users/…/clip.wav", "track_name": "Artist - Title",
  "clip_name": "85 BPM · D min?", "confidence": "yellow", "color_rgb": 16776960,
  "reasons": ["LOW_MARGIN"],
  "warp": {"enabled": true, "markers": [{"beat_time": 0.0, "sample_time": 0.0}, {"beat_time": 64.0, "sample_time": 45.176}],
           "per_beat_markers": null},
  "created_at": "…", "analysis_ref": "analysis-1.json"
}
```
Colors: green `0x3DC300`, yellow `0xFFD300`, red `0xFF3A34`. Live snaps them to the nearest palette entry; the actuator stores the `color_index` it reads back.

### 2.5 WebSocket `/v1/events`

URL: `ws://127.0.0.1:47823/v1/events?role=device&instance=<uuid>&since=<seq>&proto=1`

Server → client:
- `{"type":"hello","proto":1,"server_version":"0.3.0","lease":"inserter|observer","head_seq":1234,"cursor":1229}`
- `{"type":"event","seq":1235,"event_id":"uuidv7","kind":"capture.ready|analysis.result|review.changed|service.status","created_at":"…","payload":{…}}`
- `{"type":"ping","t":1734736204}`, sent every 10 s
- `{"type":"error","code":"PROTO_UNSUPPORTED","message":"…"}`, then close

Client → server:
- `{"type":"ack","seq":1235,"result":{"status":"inserted|duplicate|inboxed|failed","track_index":7,"color_index":14,"warp_verified":true,"error":null}}`
- `{"type":"pong","t":…}`
- `{"type":"analyze","request":AnalyzeRequest}` (same as POST /v1/analyze, but over the socket)

Semantics:
- **Outbox.** Events live in the SQLite `events` table (`seq INTEGER PRIMARY KEY AUTOINCREMENT`). They are kept for 30 days.
- **Replay.** On connect the server sends every `capture.ready` with `seq > max(since, server_cursor[role=device])`, then streams live events. The server-side cursor advances only on an ack, so if the device loses its local state, it does not re-insert history.
- **Ack contract.** The device acks only after the actuator has applied the command and read it back (or deliberately inboxed it). A failed apply acks with `status:"failed"`. The server then marks the capture red with `INSERT_FAILED`, raises an alert, and keeps the event re-deliverable via `/redeliver`. No silent drops.
- **Lease.** Only one `inserter` at a time. The first connection gets it. A new connection takes over if the holder missed 3 pings (30 s). Other instances (the device on a second track, a second set) are `observer`s: they show status and review lists but never insert.
- **Liveness.** If the client sees no ping for 25 s, it reconnects with backoff 0.5, 1, 2, 4, 8, then 10 s cap, ±20 % jitter.
- **Staleness.** A `capture.ready` older than 15 min at delivery time (`stale_after_s`, configurable) goes to the device **Inbox** and is acked `inboxed`. This stops twenty queued captures from piling into whatever set happens to open next. The user clicks Insert per item.
- **Version check.** A different `proto` major gets `error PROTO_UNSUPPORTED`. The device then shows "Update required" and stays an observer.

### 2.6 Device internals

- `node.script brain.mjs @autostart 1`. Node 22.18 (bundled with Max 9.1.5, verified locally) has global `WebSocket` and `fetch`, so the device has **no npm dependencies** and there is no node_modules to freeze. The rightmost outlet status is watched: on `terminated` the patch restarts the script with a backoff counter (max 5 tries per 5 min), then shows "Node stopped — click to restart".
- Brain responsibilities: WS client, local `device-state.json` (last applied seq, inbox, review cache, written atomically), a serial command queue to the actuator (one command in flight, 15 s timeout), idempotency, stale-event policy, analyze requests, and the UI model.
- **Actuator protocol** (Max messages between `node.script` and `v8 actuator.js`, as JSON strings):
  - `cmd {"id":n,"op":"insert","args":InsertCommand}` → `res {"id":n,"ok":true,"track_index":7,"duplicate":false,"warp_verified":true,"readback":{…}}`
  - Other ops: `find_clip_by_path`, `apply_analysis` (rename/color/warp the selected clip), `get_selected_clip` (`live_set view detail_clip` → `file_path`, name), `self_test`.
  - The actuator queues commands until `live.thisdevice` has banged (the Live API is not ready before that). It runs each command from a deferred (`Task`/`deferlow`) context, never inside an observer callback. That is a known Live API restriction; **verify in F16**.
- **Idempotency (I3).** Before `insert`, the actuator scans all audio tracks, `clip_slots 0`, `clip.file_path`. If one equals `args.file_path`, it returns `duplicate:true` with that track index and changes nothing. This costs one pass over the tracks and survives every crash ordering.
- **Insert sequence** (each step reads back its result):
  1. `create_audio_track(-1)`
  2. Set the track name.
  3. `create_audio_clip(file_path)`
  4. Set the clip name and color.
  5. Set `warping = 1`. The setter is deferred internally (LOM docs), so the actuator waits one deferred tick and re-reads `warping == 1`.
  6. `add_warp_marker` for each marker.
  7. Read back `warp_markers`; check each `sample_time` within 2 ms.
  8. On any failure after step 3, the clip stays, the name gets a `!` suffix, the color goes red, and the result reports `warp_verified:false`.
- **Queue while Node is down (R9).** The service outbox holds events. Inside the device, the actuator → Node direction (user clicks "Analyze" while Node is restarting) is queued in the actuator (max 20) and flushed on Node `loadend`.

### 2.7 Extension internals

- **Arm.** The user clicks the action on a Samplette tab. The SW calls `chrome.tabCapture.getMediaStreamId({targetTabId})` (needs the action-click invocation; verified in the Chrome docs). It then ensures the offscreen doc exists (`reasons:["USER_MEDIA"]`; no lifetime limit, verified) and sends it the streamId. The streamId is single-use and expires in seconds, so this is done immediately.
- **Offscreen.** Runs `getUserMedia({audio:{mandatory:{chromeMediaSource:"tab",chromeMediaSourceId}}})` and connects `MediaStreamSource → destination` so the tab stays audible (capture mutes it; verified). It also feeds `AudioWorkletNode("ring")`. The worklet owns a preallocated `Float32Array` ring (default 120 s × 2 ch × context rate; about 46 MB at 48 kHz) and counts quanta to detect dropouts (`dropped_quanta`).
- **Mark in / out.** Two `chrome.commands` (default `Alt+Shift+I` / `Alt+Shift+O`; a single-key toggle is an option). "Out" snapshots the ring (the worklet transfers a copy), encodes PCM 24-bit WAV, computes sha256 (WebCrypto), writes a **pending** outbox record to IndexedDB, then asks the SW to upload. "In" alone without "out" within 5 min auto-expires with a badge hint. "Out" without "in" uses `out − 30 s`.
- **Outbox.** Uses IndexedDB in the extension origin with `unlimitedStorage`, so Chrome does not evict it. States: `pending → uploading → done` (blob deleted after `done` + 24 h) or `dead` (keeps the blob; popup offers "Download WAV" + "Retry").
  - Uploads come from the SW. Triggers: immediately after capture, a `chrome.alarms` alarm every 1 min, and popup open.
  - Backoff: 2 s × 2^n, capped at 5 min.
  - Retryable: network error, 503, 507, 5xx. Non-retryable 4xx goes to `dead`.
  - Records stuck in `uploading` > 2 min (the SW was killed) reset to `pending`.
- **Disarm detection.** `tabCapture.onStatusChanged` reports `stopped` (tab closed, or Chrome stopped capture). The badge shows a gray "OFF" and a notification says "capture disarmed". A track change inside the same tab (SPA navigation) does not disarm (Chrome docs: capture survives navigation; **verify on samplette.io**).
- **Badge.** A red count = open red reviews. A yellow count = open yellow reviews. A gray number = pending outbox. A `!` on gray = service unreachable for > 2 min. The SW keeps this current with `chrome.alarms` (1 min) polling `GET /v1/captures?review=open` and `/v1/health`. No persistent WS in the SW, because MV3 SWs die.

## 3. Confidence model and fusion

### 3.1 Raw signals (from `estimators/`, saved in `analysis.signals` and golden snapshots)

All audio is decoded once (soundfile + soxr; ffmpeg fallback). Models receive arrays, per spike-deps.md.

| Signal | Definition |
|---|---|
| `active_s` | Seconds where 50 ms frame RMS > −50 dBFS |
| `beat_this_bpm` | `60 / median(diff(beats))` over Beat This `final0` beats; null if < 8 beats |
| `ibi_cv` | `1.4826 · MAD(diff(beats)) / median(diff(beats))` (robust tempo spread) |
| `downbeat_ratio` | `n_downbeats / n_beats` (expect about 1/4 for 4/4; > 0.5 means downbeats are unreliable; spike saw every beat marked as a downbeat on static harmony) |
| `essentia_bpm_ticks` | `60 / median(diff(ticks))` from `RhythmExtractor2013(method="multifeature")`. Its `bpm` output is histogram-quantized (spike), so we use the ticks |
| `essentia_conf` | RhythmExtractor2013 confidence (0–5.32) |
| `skey_probs[24]` | `mean(chromanet(...), dim=0)`. Verified: the output already sums to 1. `skey_top = top-2`, `skey_margin = p1 − p2` |
| `essentia_key[profile]` | `KeyExtractor(profileType=p)` → (key, scale, strength) for `edma`, `temperley`, `bgate` |
| `meta_bpm`, `meta_key` | From Samplette, normalised (enharmonics → sharps; "D min" ≡ "D minor") |
| `capture_dropouts` | `capture_health.dropped_quanta > 0` |

### 3.2 Agreement functions (`fusion/agree.py`)

- `bpm_rel(a, b)`:
  - `"same"` if `|a − b| / b ≤ 0.02`
  - else `"octave"` if `|a − 2b| / 2b ≤ 0.02` or `|a − b/2| / (b/2) ≤ 0.02`
  - else `"triplet"` if the same test passes at ratio 3/2 or 2/3
  - else `"different"`
- Charter fusion "agree" = `same | octave`.
- `key_rel(a, b)`:
  - `"same"` if identical after normalisation
  - `"relative"` if relative major/minor (same pitch-class set)
  - `"fifth"` if the tonic is ±7 semitones with the same mode
  - `"parallel"` if same tonic, other mode
  - else `"different"`
- Charter fusion "agree" = `same | relative`.

### 3.3 Fusion rule (exactly the charter rule, per dimension)

```
A = primary estimate (bpm: beat_this_bpm, fallback essentia_bpm_ticks; key: skey top-1, fallback essentia edma)
M = metadata value (may be null)
if M is null:                 value = A,  runner_up = secondary estimator if it disagrees, else skey top-2
elif agree(A, M):             value = M,  source = samplette     (octave: label uses M; grid uses beats)
else:                         value = A,  runner_up = M, reasons += META_DISAGREE (forces ≥ yellow, "?")
```

Open Q2 proposes one extension: if `M` disagrees with `A` but agrees with the secondary estimator, two of three sources agree, so use `M` (still yellow). Not adopted until the leader decides, because it changes the charter rule.

### 3.4 Scoring rules (`confidence/bpm.py`, `confidence/key.py`) — initial thresholds in `thresholds.toml`

Each dimension starts green. Each rule that fires adds a reason code and raises the level to at least the stated level. Overall = worst of bpm, key and system.

**BPM**

| Reason | Fires when | Level |
|---|---|---|
| `NO_BEATS` | `beat_this_bpm` null and `essentia_bpm_ticks` null | red |
| `AUDIO_TOO_SHORT` | `active_s < 10` | red |
| `AUDIO_SHORT` | `10 ≤ active_s < 30` | yellow |
| `EST_DISAGREE` | `bpm_rel(bt, es) ∈ {triplet, different}`, no meta or meta agrees with neither | red |
| `EST_DISAGREE_META_RESOLVED` | as above, but meta agrees with one estimator | yellow |
| `EST_OCTAVE_ONLY` | `bpm_rel(bt, es) == octave` and no meta | yellow |
| `LOW_BEAT_CONF` | `essentia_conf < 1.5` | yellow |
| `TEMPO_DRIFT` | `0.04 < ibi_cv ≤ 0.08` | yellow |
| `TEMPO_DRIFT_SEVERE` | `ibi_cv > 0.08` | red, and the warp plan switches to `per_beat` |
| `DOWNBEAT_UNRELIABLE` | `downbeat_ratio > 0.5` or `< 0.1` | yellow (the grid anchor may be off by a beat) |
| `META_DISAGREE` | meta present and `!agree(A, M)` | yellow |

**Key**

| Reason | Fires when | Level |
|---|---|---|
| `KEY_FAILED` | S-KEY raised an error or `active_s < 10` | red |
| `AUDIO_SHORT` | `10 ≤ active_s < 30` | yellow |
| `EST_DISAGREE` | `key_rel(skey1, edma) ∈ {fifth, parallel, different}`, no meta or meta agrees with neither | red |
| `EST_DISAGREE_META_RESOLVED` | as above, but meta agrees with one | yellow |
| `VERY_LOW_MARGIN` | `skey_margin < 0.03` | red |
| `LOW_MARGIN` | `0.03 ≤ skey_margin < 0.08` | yellow |
| `EST_RELATIVE_ONLY` | `key_rel == relative` and `skey_margin < 0.08` | yellow (mode ambiguous) |
| `LOW_STRENGTH` | `edma strength < 0.6` | yellow |
| `META_DISAGREE` | meta present and `!agree(A, M)` | yellow |

**System** (applies to overall)

| Reason | Fires when | Level |
|---|---|---|
| `ANALYSIS_FAILED` | Job failed 3 attempts | red; a clip is still inserted, named `?? BPM · ?? key !` |
| `CAPTURE_DROPOUTS` | `capture_dropouts` | yellow |
| `SILENT_INPUT` | `active_s < 1` | red |
| `WARP_FAILED` / `INSERT_FAILED` | Reported back by the device | red |
| `MODEL_FALLBACK` | Primary estimator unavailable | yellow |

Thresholds are **placeholders until calibration** (S-KEY probabilities are diffuse on real music: 0.27 vs 0.18 on the spike's real piano; neural scores are overconfident on wrong answers). `thresholds.toml` carries a `version` that is stamped into every result.

Naming:
- green: `85 BPM · D min`
- yellow: a `?` after the flagged dimension, e.g. `85 BPM · D min?`
- red: both candidates, e.g. `85/170 BPM? · D min/F maj?`
- system red: a trailing `!`
- The track name is `Artist - Title`, falling back to `YouTube <id>`, then `Capture <HH:MM>`.

### 3.5 Calibration gate (R1, R8)

- **Wrong BPM:** `|v − label| / label > 0.02`. Octave errors count as wrong.
- **Wrong key:** not `same` (relative counts as wrong for the silent-error metric). mir_eval weighted score is reported separately.
- `silent_error_rate = #(overall green ∧ (bpm wrong ∨ key wrong)) / #(overall green)`, also reported per dimension.
- **Gates** in `golden.yml`:
  - `silent_error_rate ≤ 0.02`, or ≤ 1 clip while green count < 50
  - `green_fraction ≥ 0.20`. This is an anti-degenerate gate: all-red would pass the silent-error gate while defeating R1 through alarm fatigue.
  - `false_alarm_rate` (correct-but-flagged ÷ flagged) reported, warn > 0.6
  - Every snapshot's `analyzer_version` must equal the pinned versions, otherwise fail with "regenerate snapshots" (`crate-capture golden snapshot`, run locally, needs the audio).
- **Until the user labels the set:** synthetic fixtures, generated deterministically in CI (spike-deps F1–F3 plus adversarial ones: tempo ramp → expect ≥ yellow, 8 s clip → red, silence → red, noise → key red, a 3/4 waltz → `DOWNBEAT_UNRELIABLE` or correct).
- **Corrections loop.** Every `POST /review` with `corrected` adds a row to `golden/candidates.csv`, so the user's review work grows the golden set.

## 4. Feature breakdown

Sizing: each feature is one developer, one sitting, with its own unit tests and bench test. "Deps" means a hard dependency on merged code. Contracts let most features start against mocks.

| # | Feature | Scope | Deps | Acceptance criteria |
|---|---|---|---|---|
| **F0** | Repo skeleton + base CI | Dirs per §2.1; `service/pyproject.toml` with the verified pins (torch CPU index on Linux, see F20); `extension/` WXT init; `device/` vitest; `ci.yml` with path-filtered jobs (lint + empty tests) | — | `ci.yml` green on PR; `uv sync --frozen` works on macOS arm64 + ubuntu; `npm ci && npx wxt build` works |
| **F1** | Contracts | All JSON Schemas in §2.4/2.5, examples (valid + invalid), TS + pydantic generation, `contract` CI job checks generated files are up to date | F0 | Every example validates (invalid ones fail) in both Python and TS; drift check fails if a schema changes without regeneration |
| **F2** | Service core + ingest | FastAPI app, config, SQLite (WAL, `synchronous=FULL`, `PRAGMA user_version` migrations + pre-migration backup), atomic library writer, `POST /v1/captures`, `GET captures`, health/ready, structured JSON logging | F1 | Duplicate POST → 200 duplicate; same id + different sha → 409; kill -9 during upload leaves no DB row and the tmp file is swept on restart; disk < 2 GB → 507; `/ready` 503 when the library is not writable |
| **F3** | Event outbox + WS | `events` table, hub, `/v1/events` with hello/replay/ack/ping, cursor, lease, stale flag | F2 | Python test client: 5 events while disconnected → all 5 replayed in order on reconnect; ack advances cursor; a second client is an observer; missed pings → lease handover; restart service → replay intact |
| **F4** | Estimators | Wrappers for Beat This `final0`, Essentia rhythm/key, S-KEY probs; single decode path; models from a local path with sha256 manifest; `fetch-models`; outputs `signals.v1` | F0 | Synthetic fixtures F1–F3 produce expected raw signals (F3 octave case documented); no network access at analysis time (test with network blocked); missing model → `/ready` 503 with a named model |
| **F5** | Confidence + fusion (pure) | `agree.py`, `fuse.py`, `bpm.py`, `key.py`, `naming.py`, `thresholds.toml` | F1 | Table-driven tests: ≥ 1 case per reason code + every fusion branch; property test: adding any red-level reason never lowers the level; naming matches §3.4 exactly |
| **F6** | Analysis pipeline | Job state machine `received → analyzing → analyzed → delivered \| failed`; subprocess worker (spawn, models loaded once, 120 s timeout, `nice 10`, `torch.set_num_threads(2)`); startup recovery (`analyzing` → `received`, attempts + 1; 3 → failed + red insert); region cut + downbeat-aligned `clip.wav`; emits `capture.ready` | F2, F3, F4, F5 | Kill the worker mid-job → job retried, one result; poison file → failed after 3, red event emitted; p95 end-to-end (ingest → event) < 10 s for a 120 s buffer on M-series; `clip.wav` sample 0 = downbeat ± 1 ms on fixtures |
| **F7** | Alerts | macOS notification via `osascript display notification` from the LaunchAgent (**verify it shows under launchd**), optional ntfy, coalescing (≤ 1 per 10 s, batch "3 captures need review") | F6 | Yellow/red → exactly one notification (coalesced); green → none; ntfy failure doesn't affect the pipeline |
| **F8** | Analyze-in-Live endpoint | `POST /v1/analyze` + WS `analyze`, path-based, cache, `analysis.result` event, `GET /v1/analyses/{id}` | F6 | Analyze an AIFF, MP3 and WAV; cache hit < 100 ms; missing file → 404; same scoring as captures (shared code path) |
| **F9** | Sync-folder copy (R6) | Background task: copy library files to `sync.dir/<YYYY/MM>/<capture_id>/` (tmp + rename + sha verify); `sync` table; retry every 5 min; folder missing = offline | F2 | 20 captures with the folder absent → 0 copied, 0 errors in the pipeline; folder appears → all 20 copied, checksums match; ingest latency unchanged (sync never blocks) |
| **F10** | Golden harness + gate | `crate-capture golden snapshot` (audio → snapshots), `golden evaluate` (snapshots + labels → metrics + `docs/calibration-report.md`), `golden.yml` gates in §3.5, synthetic generator | F4, F5 | Gate fails when a deliberately loosened threshold creates a wrong-but-green; fails on all-red; fails on a version mismatch; report lists every silent error with its signals |
| **F11** | Install, upgrade, rollback, doctor | `install.sh` (uv sync into `releases/<ver>`, `current` symlink, plist from template, `launchctl bootstrap gui/$UID`, fetch models, write config), `upgrade.sh <tag>`, `rollback.sh`, `uninstall.sh` (keeps the library), `crate-capture doctor` | F2 | Fresh HOME install works end to end; `upgrade` then `rollback` returns to the previous version with the DB intact; `doctor` reports ≥ 10 named checks with fix hints; `plutil -lint` passes |
| **F12** | Extension capture core | Manifest (stable `key`, `tabCapture`, `offscreen`, `storage`, `unlimitedStorage`, `alarms`, `notifications`, host `http://127.0.0.1/*`), arm flow, offscreen doc, passthrough, ring worklet with dropout counter | F0 | Test-tone page: the tab stays audible while armed; the ring holds the last 120 s; tab close → disarm notification; Playwright with `--allowlisted-extension-id` captures a 440 Hz tone, FFT peak within 1 Hz |
| **F13** | Mark + WAV + outbox + upload | Commands, snapshot, WAV encoder, sha256, IndexedDB outbox, uploader with retry classification, dead-letter + Download | F12, F1 | WAV length = out − in ± 50 ms (R2/M2 test); service down for 10 min → captures upload on recovery in order; 400 → dead, WAV downloadable; SW killed mid-upload → no duplicate (same Idempotency-Key) |
| **F14** | Samplette scraper | `scrape.ts` pure function, content script, metadata dialog handling, `scrape_warnings` | F1 | 5 saved Samplette pages (fixtures) → exact expected meta; page without metadata dialog → nulls + warning, never throws; selector change → warning, not crash |
| **F15** | Extension status UX | Badge logic, popup (service health, outbox list, needs-review, Copy diagnostics), alarms polling | F13, F3 | Badge states in §2.7 reproduced in unit tests with a mocked fetch; "Copy diagnostics" includes the last 500 log lines + versions |
| **F16** | **M1 spike: actuator** (first, highest risk) | `actuator.js` in `v8` (fallback `js`): insert sequence with readbacks, idempotency scan, apply_analysis, self-test button (inserts a bundled 120 BPM click WAV and verifies) | — | Verified in Live 12.4.16: track + clip + name + color + `warp_markers` readback within 2 ms; click WAV in sync over 8 bars vs the metronome; second insert of the same path → duplicate, no new track; records which LOM quirks were real in `docs/live-api-notes.md` |
| **F17** | Device brain | `brain.mjs` + libs: WS client, reconnect, cursor + `device-state.json`, command queue, stale → Inbox, lease/observer, analyze requests, Node restart handling | F1, F16 (protocol); F3 may be mocked | vitest: replay/ack ordering, at-least-once + duplicate → single track (mocked actuator), stale → inbox, restart mid-insert → no duplicate; manual: kill Node in Live → restarts, pending events delivered |
| **F18** | Device UI + Analyze-in-Live | Panel: connection, Node state, Needs review list (from `/captures?review=open`), Inbox, selected-clip analysis via `detail_clip` observer, `live.drop` for files, Apply, Mark OK → `/review` | F17, F8 | Select an audio clip → key/BPM/confidence within 5 s for a 3 min file; Apply renames, colors and warps; dropping a Finder file analyzes it; Mark OK clears it from the device and extension lists |
| **F19** | Device freeze + install | Freeze checklist, `install.sh` copies the `.amxd` into the User Library, version shown in the device, `send_event.py` | F16–F18 | A frozen device in a fresh set works with no external files; version mismatch with the service → "Update required" |
| **F20** | CI/CD workflows | `ci.yml` (full), `golden.yml`, `nightly-macos.yml`, `release.yml`, branch protection, caches (uv, npm, torch hub) | F0, F10 | PR to main blocked on red; the release on tag `v*` produces a GitHub Release with the extension zip, `.amxd`, lock files and checksums; nightly macOS job installs into a temp HOME and runs estimator smoke |
| **F21** | E2E + chaos harness | Python fake-extension + fake-device; scenarios: kill service during ingest / analysis / before ack; kill device before ack; disk full; service down 10 min; asserts I1–I3 | F6, F3, F13 (fake ok) | All scenarios pass in CI (Linux, with real estimators on synthetic audio); each capture ends in exactly one terminal state; zero duplicate inserts |

**Parallel waves (3–5 at a time)**

| Wave | Features | Notes |
|---|---|---|
| W0 | F0 | One sitting, unblocks everything |
| W1 | F1, F4, F5, F12, F16 | F16 starts first; F14 can join if a 6th developer is free |
| W2 | F2, F3, F13, F14, F17 | |
| W3 | F6, F10, F11, F15, F9 | |
| W4 | F7, F8, F18, F20, F21 | Then F19 to finish |

## 5. Delivery and rollout

### 5.1 Build order and milestones

| Milestone | Features | User-visible result |
|---|---|---|
| M1 | F16 (+ F0) | A hard-coded insert works and is verified in Live; the API quirks are known before anything depends on them |
| M2 | F12, F13, F14 against a mock `/v1/captures` (FastAPI stub in F2's test kit or the F21 fake) | Captures are saved and survive service outages |
| M3 | F2–F8, F10, F11, F17, F18 | The full loop with confidence |
| M4 | F9 | Sync folder |
| Always on | F20, F21 | Added from W3; F21 gates release |

### 5.2 Local install (R7)

- `scripts/install.sh`:
  - Checks: macOS arm64, uv, ffmpeg, Live path, free disk.
  - `git archive` the tagged release into `~/Library/Application Support/crate-capture/releases/<ver>/`, then `uv sync --frozen --python 3.12` there.
  - `crate-capture fetch-models` (sha-verified; the Beat This checkpoint is mirrored as a release asset because the JKU host is a single point of failure, per the spike).
  - Points `current` at the release.
  - Renders the plist into `~/Library/LaunchAgents/com.cratecapture.service.plist`.
  - Runs `launchctl bootstrap gui/$(id -u) <plist>` and waits for `/v1/ready`.
  - Builds the extension into `…/crate-capture/extension/current/`. The user does "Load unpacked" **once**; the path is stable across upgrades.
  - Copies the `.amxd` to `~/Music/Ableton/User Library/Presets/Audio Effects/Max Audio Effect/crate-capture.amxd` and keeps the previous one as `crate-capture.prev.amxd`.
- Plist keys:
  - `ProgramArguments = [<current>/.venv/bin/crate-capture, serve]`
  - `KeepAlive = {SuccessfulExit = false}`, `RunAtLoad = true`, `ThrottleInterval = 10`
  - `Nice = 5`, `ProcessType = Interactive`. This protects Live's audio thread: analysis runs at nice 10 in a subprocess with 2 torch threads.
  - `StandardOutPath` / `StandardErrorPath` under `~/Library/Logs/crate-capture/`
  - `EnvironmentVariables = {TORCH_HOME, CRATE_CAPTURE_CONFIG}`

### 5.3 Upgrades and rollback

- One version for the whole repo (`vX.Y.Z` tag). Each part reports it; `/v1/status` shows the device and extension versions last seen.
- **Service.** `upgrade.sh vX.Y.Z` installs the new release next to the old one, backs up `state.sqlite` (`sqlite3 .backup`) to `backups/`, flips `current`, and runs `launchctl kickstart -k`.
  - If `/v1/ready` is not 200 within 60 s, it **automatically rolls back** (flips the symlink back, restores the DB backup if a migration ran, kickstarts again) and exits non-zero.
  - Migrations are additive only (new tables or nullable columns). An older release can then run against a newer DB, which makes `rollback.sh` safe without a DB restore in the normal case.
  - Keep 3 releases.
- **Extension.** The new build is copied into `extension/current/`. The user clicks reload in the popup ("Reload extension" button → `chrome.runtime.reload()`). The stable `key` keeps the ID, so IndexedDB outbox, settings and the CORS allowlist survive. Rollback = copy `extension/prev/` back.
- **Device.** The `.amxd` is overwritten in place; sets that reference it pick it up on next load. Rollback = restore `crate-capture.prev.amxd`.
- **Protocol compatibility.** `/v1` and WS `proto=1` stay backward compatible within a major version. New fields are optional, and readers ignore unknown fields (enforced: schemas use `additionalProperties: true` for responses, `false` for requests).
- **Data.** Never deleted by upgrade, rollback or uninstall. `crate-capture reindex` rebuilds the DB from the library folder (`meta.json` + latest `analysis-*.json`).

### 5.4 Logs and observability

- `service.jsonl` has one JSON object per line: `ts, level, event, capture_id, request_id, state_from, state_to, duration_ms, error_code`. The minimum events are `capture.received`, `job.started`, `job.finished`, `event.emitted`, `event.acked`, `alert.sent`, `sync.copied`, `error`.
- `device.jsonl` is written by Node (also echoed to the Max console at warn+).
- The extension keeps a 500-line ring in `chrome.storage.local`, exposed through "Copy diagnostics".
- `crate-capture doctor` checks:
  - launchd loaded, port listening, `/ready`
  - model sha, ffmpeg, disk, DB `integrity_check`
  - oldest pending job age, unacked events, device last seen, extension last seen
  - sync backlog, last 10 errors
- `crate-capture replay <capture_id>` re-runs analysis into `analysis-<n+1>.json` (append-only) for debugging threshold changes.

## 6. Risks and containment

| Risk | Containment |
|---|---|
| **Live API quirks** (`add_warp_marker` args, deferred `warping`, calls from observer context, `create_audio_clip` on a frozen track) | F16 spike first; downbeat-aligned `clip.wav` so only 2 markers are needed; readback verification; on failure the clip still lands red with `WARP_FAILED` (I1 and I2 hold) |
| **Miscalibrated thresholds → silent errors** (R1) | Rule-based reasons; snapshot gate with green-fraction floor; corrections loop grows the golden set; thresholds versioned and stamped in results |
| **Neural scores overconfident** (spike: Beat This 0.995 at half tempo) | Confidence comes from cross-estimator disagreement + margin, never from raw model scores alone |
| **Duplicate tracks** after crash/replay | `file_path` scan idempotency in the actuator + server cursor + one inserter lease |
| **Event flood into the wrong set** after a long outage | Stale → Inbox policy |
| **Analysis causes audio dropouts in Live** | Subprocess at nice 10, 2 threads, `ProcessType` Interactive (not Background, which would make it too slow); measure CPU in the F6 bench while Live plays |
| **Model host disappears / offline first run** | Models mirrored as release assets, sha-pinned, local paths only at runtime |
| **Dependency drift** (S-KEY over-pins, torchaudio 2.9 I/O removal, Essentia cp312 wheels exist only up to dev1389) | `uv.lock` committed; own I/O; pin `essentia==2.1b6.dev1389` (verified: latest dev1438 ships cp314 only); nightly macOS job catches wheel breakage |
| **MV3 SW killed mid-upload; Chrome restart** | IndexedDB outbox + alarms; idempotent POST; `unlimitedStorage` |
| **Samplette DOM changes** | `scrape_warnings`; nulls never block capture; metadata is a prior only |
| **Node for Max crash loop** | Patch restarts with backoff and shows the state; the service outbox holds events (R9) |
| **SQLite corruption** | WAL + `synchronous=FULL` on state changes; DB rebuildable from the library (I4); backup before migrations |
| **Localhost CSRF from web pages** | Custom header forces preflight; CORS allows only the pinned extension ID; loopback bind |
| **Licenses** | Essentia AGPL-3.0, S-KEY weights non-commercial research only, Beat This MIT (code + weights). Fine for personal local use; must be revisited before any distribution or the v2 cloud worker |

## 7. Verification log

**Verified 2026-12-20**

| Fact | How verified |
|---|---|
| `beat-this` 1.1.0 on PyPI is py3-none-any (MIT); `File2Beats(checkpoint_path='final0', device='cpu', float16=False, dbn=False)` | Installed |
| Beat This `checkpoint_path` accepts a local file and only downloads if the file is not found | Read `inference.py` |
| PyPI `skey` is an **unrelated package** ("SecureKey test"). S-KEY must come from `git+https://github.com/deezer/skey@80d9590` or be vendored | PyPI metadata |
| S-KEY `detect_key` returns labels only and reloads the checkpoint per call. Using `load_checkpoint` + `load_model_components` directly gives 24-way probabilities summing to 1 | Ran it; returns "error" on short audio |
| S-KEY code is MIT; weights are non-commercial research only | Repo README |
| Essentia cp312 macOS arm64 wheels exist for `2.1b6.dev1389` (macosx_15_0) and Linux x86_64; latest `dev1438` is cp314 only | PyPI |
| `RhythmExtractor2013` and `KeyExtractor` exist; `TempoCNN` is not in the plain `essentia` wheel | Ran it |
| Full stack resolves with uv for py3.12 on aarch64-apple-darwin (needs macOS 15 target) and Linux. Linux pulls CUDA nvidia wheels unless the torch CPU index is used | `uv pip compile` |
| Smoke test on a 40 s synthetic A-major + 120 BPM click: Beat This 120 BPM (2.4 s incl. model load), Essentia 119.98 conf 3.78, KeyExtractor A major ×3, S-KEY A major p=0.286 vs E minor 0.196 | Ran it |
| Max 9.1.5 inside Live 12.4.16; Node for Max ships Node **v22.18.0**; `typeof WebSocket === "function"`, `typeof fetch === "function"` | Ran the bundled binary |
| Max 9 has `v8` (ES6+, "Modern Engine") and `js` (ES5, "Legacy Engine"); `live.drop` present | Bundled refpages |
| `node.script` status outlet emits start/`loadend`/`terminated`; it auto-restarts up to 5 times on early crash; `@autostart` | Cycling '74 docs via search results |
| `tabCapture.getMediaStreamId` needs extension invocation (action click); the streamId is single-use and expires in seconds; usable in an offscreen doc since Chrome 116; capture mutes the tab; capture persists across navigations; `--allowlisted-extension-id` bypasses invocation for tests | Chrome docs |
| Offscreen: only `AUDIO_PLAYBACK` has a lifetime limit (30 s silence); one offscreen doc per extension; only the `runtime` API is available | Chrome docs |
| LOM `ClipSlot.create_audio_clip(path)` errors on non-audio or frozen tracks | Cycling '74 LOM docs |
| `Clip.add_warp_marker` takes a dict `{beat_time, sample_time?}`, warped clips only; `sample_time` must lie between neighbouring markers; segment BPM 5–999 | Cycling '74 LOM docs |
| `warping` setter is deferred internally; `warp_markers` get since Live 11 | Cycling '74 LOM docs |
| npm: `wxt` 0.21.5, `vitest` 5.1.2, `@playwright/test` 1.66.1 | npm registry |

**Unverified (owner feature in brackets)**

- `LiveAPI` availability inside the `v8` object [F16; fallback `js`].
- Whether `add_warp_marker`'s `sample_time` is in seconds (the readback format says seconds; the doc's bound mentions `sample_length` in samples) [F16].
- `create_audio_clip` minimum Live version (the design doc says 12.0.5) [F16; irrelevant on 12.4.16].
- WXT unlisted page `entrypoints/offscreen/index.html` → `/offscreen.html` [F12].
- `osascript display notification` visibility from a LaunchAgent [F7].
- That capture survives Samplette's SPA track changes [F12].
- That Node for Max doesn't start while the Live audio engine is off (claim from the design doc) [F17; handled either way by the outbox].

## 8. Open questions for the leader

1. **Top-level `contracts/`.** It is not in the charter's layout list. I recommend it as the single source of truth for 3 languages. Alternative: `docs/api/schemas/`.
2. **Fusion "2 of 3" extension (§3.3).** When metadata disagrees with the primary estimator but agrees with the secondary one, use metadata (still yellow)? It changes the charter rule, so it is the leader's call.
3. **Torch pin.** S-KEY's tested pins (torch 2.7.1, numpy 2.2) or spike-deps' latest + `override-dependencies` (torch 2.16)? Robustness preference: the **pinned** combination the model authors tested, with our own I/O. Upgrade later behind the golden gate.
4. **Frozen `.amxd` in git.** Git LFS, plain binary commit (a few MB), or GitHub Release asset only? I recommend a plain commit under `device/release/` plus the release asset.
5. **Stale threshold** for auto-insert (15 min proposed) and ring-buffer length (120 s proposed, about 46 MB RAM, about 35 MB WAV per capture at 24-bit/48 kHz stereo). Both are UX/taste calls, possibly for the user.
6. **Region alignment.** `clip.wav` starts at the first downbeat at or after the in-point (with `region.wav` keeping the exact user region). If the user prefers the clip to start exactly at their in-point, we need a negative-beat warp marker or start-marker handling, which is less robust.
7. **macOS runner budget.** Private repos bill macOS minutes at 10×, so I propose macOS CI as nightly + on release tags only.
