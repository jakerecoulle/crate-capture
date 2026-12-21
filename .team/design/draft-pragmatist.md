# Draft: pragmatist lens (simplest design that meets the charter and ships fastest)

Author: architect (pragmatist). Round 1. Status: draft.
Inputs: `.team/charter.md` (incl. decision log of 2026-12-20: R1 gate definitions, 180 s buffer, Alt+Shift+S), `.team/inputs/design-doc.md`, `.team/quality/*`.

## 1. Approach

- **Three local processes, one contract, few dependencies.** Extension (WXT/TS) → service (Python 3.12, FastAPI, one process, SQLite from stdlib) → M4L device (Node for Max + classic `js`). No Redis, no WebSocket library, no npm deps in the device, no message broker.
- **Service-side durable event log + HTTP long-poll instead of WebSocket.** The device pulls `GET /v1/events?after=<cursor>` and acks. Events live in SQLite, so anything produced while Live/Node for Max is down is delivered on next boot, in order, with no device-side queue to build or test (satisfies R9 "device queues events while Node for Max is down" by mechanism change — see Open question Q1). Node ≥ 20 (bundled with Live 12's Max) has global `fetch`, so the frozen .amxd needs no `node_modules`.
- **Split analysis into "extract raw signals" (slow, model-bound) and "score + fuse" (pure function).** The R1 gate in CI runs the pure scorer against *cached signals* of the golden set committed as JSON, so CI is fast, cheap, copyright-free (no audio in git) and deterministic. Full-model extraction runs locally (`make golden`) and on synthetic fixtures in CI.
- **Device JS is a dumb executor.** All decisions (names, colors, warp markers) are computed in the service and shipped as an `insert` payload; Node for Max turns it into a flat list of LOM ops; the `js` object executes ops and reads back state for the self-test. Logic stays testable in CI; the untestable surface in Live stays ~150 lines.
- **De-risk Live first.** Feature F2 (LOM spike + executor with a hard-coded WAV) starts day one in parallel with everything else because `add_warp_marker` argument format is the biggest unknown.

## 2. Components and interfaces

### 2.1 Monorepo layout

```
crate-capture/
├── Makefile                      # install, dev, test, golden, smoke, uninstall
├── contracts/                    # single source of truth for JSON shapes
│   ├── capture-meta.schema.json
│   ├── result.schema.json
│   ├── event.schema.json
│   ├── error.schema.json
│   └── examples/*.json           # valid examples; every part's tests load these
├── extension/                    # WXT + TypeScript, MV3
│   ├── wxt.config.ts
│   ├── package.json              # wxt, typescript, vitest, jsdom, @playwright/test
│   ├── entrypoints/
│   │   ├── background.ts         # commands, arm, offscreen lifecycle, badge
│   │   ├── offscreen/index.html  # unlisted page
│   │   ├── offscreen/main.ts     # getUserMedia(tab), AudioContext passthrough, ring buffer, upload, retry queue (IndexedDB)
│   │   ├── samplette.content.ts  # matches https://samplette.io/*; scrapes metadata; reports track changes
│   │   └── popup/                # arm button, last 10 captures + status
│   ├── public/ring-worklet.js    # AudioWorkletProcessor, posts Float32 frames
│   ├── lib/wav.ts                # encodeWavFloat32(channels[], sr) -> Blob   (pure)
│   ├── lib/ring.ts               # RingBuffer(seconds, sr, ch) incl. segment boundary (pure)
│   ├── lib/scrape.ts             # scrapeSamplette(doc) -> SampletteMeta     (pure)
│   ├── lib/api.ts                # typed client for /v1
│   └── tests/{unit,fixtures/pages/*.html,e2e/test-tone.html}
├── service/                      # Python 3.12, uv
│   ├── pyproject.toml            # package crate_capture; scripts: crate-capture-service, crate-golden
│   ├── uv.lock
│   ├── src/crate_capture/
│   │   ├── app.py                # FastAPI app factory, routes
│   │   ├── config.py             # ~/.config/crate-capture/config.toml (pydantic-settings optional; tomllib is stdlib)
│   │   ├── models.py             # pydantic models mirroring contracts/
│   │   ├── store.py              # sqlite3: captures, events; PRAGMA user_version migrations
│   │   ├── library.py            # on-disk layout, fsync, clip cutting (soundfile)
│   │   ├── jobs.py               # single worker thread, startup recovery
│   │   ├── analysis/
│   │   │   ├── signals.py        # Signals dataclass (+ to/from JSON)
│   │   │   ├── beats.py          # Beat This! wrapper
│   │   │   ├── essentia_x.py     # RhythmExtractor2013 + KeyExtractor
│   │   │   ├── skey_x.py         # S-KEY wrapper returning 24 probabilities
│   │   │   └── extract.py        # extract_signals(path, region=None) -> Signals
│   │   ├── scoring.py            # score(signals, meta, thresholds) -> Result   (pure)
│   │   ├── keys.py               # key parsing/normalising, relative/same     (pure)
│   │   ├── insert.py             # build_insert(result, capture) -> InsertPayload (pure)
│   │   ├── alerts.py             # osascript notification, optional ntfy
│   │   ├── sync.py               # sync-folder copier
│   │   ├── thresholds.toml       # initial thresholds (section 2.5)
│   │   └── golden/               # cli.py: label, extract, eval, calibrate, report
│   ├── golden/
│   │   ├── labels.csv            # user labels (committed)
│   │   ├── signals.jsonl         # cached Signals per clip (committed; no audio)
│   │   └── synthetic/            # generator script; audio generated at test time, not committed
│   └── tests/
├── device/
│   ├── CrateCapture.amxd         # frozen Max Audio Effect (binary, committed per release)
│   ├── src/
│   │   ├── node/main.mjs         # node.script: long-poll, ack, /analyze, review list; no npm deps
│   │   ├── node/plan.mjs         # insertPayload -> ops[]                   (pure, tested)
│   │   └── js/lom.js             # classic js object: executes ops[], observes detail_clip, self-test
│   ├── test/*.test.mjs           # node --test with fake LiveAPI recorder
│   └── SELFTEST.md               # manual checklist (DoD)
├── scripts/
│   ├── launchd/io.cratecapture.service.plist.tmpl
│   ├── install.sh / uninstall.sh
│   ├── send_event.py             # M1 driver: inject an insert event for a WAV
│   └── smoke.sh                  # POST click-track capture, wait for event, print result
├── docs/{setup.md, contract.md, confidence.md, testing.md}
└── .github/workflows/{ci-service.yml, ci-extension.yml, ci-device.yml, golden-gate.yml, release.yml}
```

### 2.2 Network and storage

- Service binds `127.0.0.1:47390` only. Base path `/v1`. Port overridable in config; extension and device read it from their settings (default 47390).
- **Origin check (no auth):** reject with 403 `forbidden_origin` any request whose `Origin` header is present and not `chrome-extension://*`. Node for Max sends no Origin. This blocks drive-by POSTs from web pages to localhost without a token-pasting step.
- Library root (config `library_dir`, default `~/Music/crate-capture/library`):
  `<capture_id>/buffer.wav` (whole uploaded buffer), `clip.wav` (in/out region, PCM float32 copy, the file Live loads), `meta.json`, `result.json`.
  Capture id: `cap_YYYYMMDD_HHMMSS_<6 hex>`.
- SQLite `~/Library/Application Support/crate-capture/state.db`, WAL mode:
  - `captures(id TEXT PK, client_capture_id TEXT UNIQUE, status TEXT, level TEXT, needs_review INT, created_at, updated_at, error TEXT, synced_at TEXT, sha256 TEXT)`
  - `events(id INTEGER PK AUTOINCREMENT, type TEXT, capture_id TEXT, payload JSON, created_at, acked_at, ack_status TEXT)`
- Durability: files written to `*.tmp`, `fsync`, `rename`, then DB row committed, **then** 202 returned (charter R9 decision).

### 2.3 HTTP API (service)

All errors: `{"error": {"code": "<snake_case>", "message": "<human text>"}}`.

| Method + path | Request | Success | Errors |
|---|---|---|---|
| `GET /v1/health` | — | 200 `{"ok":true,"version":"0.1.0","models_loaded":true,"queue_depth":0,"pending_events":0}` | — |
| `POST /v1/captures` | `multipart/form-data`: `audio` = WAV (float32 or PCM16/24, mono/stereo), `meta` = JSON per `capture-meta.schema.json` | 202 `{"id":"cap_…","status":"queued"}`; 200 same body if `client_capture_id` already seen (idempotent retry) | 400 `invalid_meta`, 403 `forbidden_origin`, 413 `too_large` (>300 MB), 415 `unsupported_audio`, 422 `region_out_of_bounds`, 507 `storage_unavailable` |
| `GET /v1/captures/{id}` | — | 200 `Capture` | 404 `not_found` |
| `GET /v1/captures?needs_review=true&limit=50` | — | 200 `{"captures":[Capture…]}` newest first | — |
| `POST /v1/captures/{id}/reviewed` | `{}` | 200 `Capture` | 404 |
| `POST /v1/analyze` | `{"path":"/abs/file.wav","meta":null}` | 200 `Result` (synchronous, ≤ 30 s for a 4-min file) | 404 `file_not_found`, 415 `unsupported_audio`, 503 `analyzer_busy` (retry after header) |
| `GET /v1/events?after=<int>&timeout=<s≤25>` | — | 200 `{"events":[Event…],"cursor":<last id or after>}`; returns as soon as ≥1 event exists, else empty list after timeout | 400 `bad_cursor` |
| `POST /v1/events/{id}/ack` | `{"status":"inserted"\|"failed","error":null\|"…"}` | 200 `{}` | 404 |

`capture-meta` (extension → service):
```json
{
  "schema": "capture-meta/1",
  "client_capture_id": "uuid-v4",
  "captured_at": "2026-12-20T22:10:00Z",
  "sample_rate": 48000, "channels": 2,
  "in_frame": 3840000, "out_frame": 4800000,
  "segment_start_frame": 0,
  "source": {"url": "https://samplette.io/", "page_title": "..."},
  "samplette": {"title": "…", "artist": "…", "year": 1972, "youtube_id": "abc123",
                "key": "D minor", "tempo": 85.0, "warnings": ["missing_year"]}
}
```
Frames are relative to the start of the uploaded `audio`. `segment_start_frame` = first frame belonging to the current Samplette track (content script reports track changes so the previous song's audio is never analyzed — see Risk 4). Service analyzes `[segment_start_frame, end)` and cuts `[in_frame, out_frame)` into `clip.wav`.

`Capture`: `{"id","status":"queued|analyzing|ready|inserted|failed","level":"green|yellow|red|null","needs_review":bool,"result":Result|null,"error":null|{code,message},"meta":{…},"paths":{"clip":"/abs/…/clip.wav","buffer":"/abs/…"}}`.

`Result` (`result/1`) — every value carries a level; schema makes `level` required and non-null:
```json
{
  "schema": "result/1",
  "level": "yellow",
  "bpm": {"value": 85.0, "source": "samplette|analysis", "level": "yellow",
          "candidates": [85.0, 170.0],
          "reasons": [{"code": "octave_ambiguous", "detail": "Beat This 85.1, Essentia 170.3"}],
          "signals": {"t_bt": 85.1, "t_es": 170.3, "c_es": 2.9, "cv": 0.021, "n_beats": 120, "t_meta": null}},
  "key": {"value": {"tonic": 2, "mode": "minor", "label": "D minor"}, "source": "analysis", "level": "green",
          "candidates": ["D minor", "F major"], "reasons": [],
          "signals": {"k_sk": "D minor", "p1": 0.61, "p2": 0.12, "k_es": "D minor", "s_es": 0.78, "k_meta": null}},
  "downbeat_s": 0.412,
  "beats_s": [0.412, 1.118, …],
  "duration_s": 94.2,
  "display": {"track_name": "Artist – Title", "clip_name": "85 BPM? · D min"}
}
```
`beats_s`/`downbeat_s` are relative to `clip.wav` start (service shifts them).

`Event` (`event/1`), type `capture.insert`:
```json
{"id": 17, "type": "capture.insert", "capture_id": "cap_…", "created_at": "…",
 "payload": {
   "clip_path": "/Users/…/clip.wav",
   "track_name": "Artist – Title",
   "clip_name": "85 BPM? · D min",
   "level": "yellow",
   "color_rgb": 16770560,
   "warp": {"mode": 0, "markers": [{"beat_time": 0.0, "sample_time": 0.412},
                                     {"beat_time": 32.0, "sample_time": 22.99}]},
   "result": { …Result… }}}
```
Colors: green `0x3DC300`, yellow `0xFFE600`, red `0xFF3636` (Live snaps to nearest palette color; verified in LOM docs for `Clip.color`).

Notation: JSON keys use `tonic` 0–11 (C=0) + `mode`; labels use C, Db, D, Eb, E, F, F#, G, Ab, A, Bb, B; clip display abbreviates `maj`/`min`.

### 2.4 Device internals

- `node/main.mjs`: loop `GET /events?after=cursor&timeout=25`; for each event, `plan.mjs` → ops → `outlet` to `js` as JSON string; `js` replies `done <event_id> ok|error <msg>`; Node `POST /ack` then persists `cursor` to `~/Library/Application Support/crate-capture/device-cursor.json`. On fetch error: backoff 1→2→5→10 s, UI dot turns grey ("service down"). Crash between insert and cursor write may duplicate one track (accepted; documented).
- Ops format (`plan.mjs` output), executed in order by `lom.js`:
  `["create_audio_track"]` (always index −1; sets `$t` = last track index) · `["set","$track","name",s]` · `["create_audio_clip","$slot0",path]` · `["set","$clip","warping",1]` · `["set","$clip","warp_mode",0]` · `["clear_warp_markers"]` · `["add_warp_marker",beat_time,sample_time]`× · `["set","$clip","color",rgb]` · `["set","$clip","name",s]` · `["readback"]`.
- `lom.js` (classic `js`, ES5 only): ~150 lines; `readback` returns `{track_name, clip_name, color, warping, warp_markers}` used both by ack (`inserted` only if readback matches) and the self-test button.
- Analyze-in-Live (R5): `lom.js` observes `live_set view detail_clip`; on change gets `file_path` (audio only; MIDI/empty → UI "cannot analyze"). `live.drop` gives a path from Finder/browser. Node `POST /v1/analyze` → device panel shows BPM, key, color dot, reasons; **Apply** runs the same ops minus `create_*` against the selected clip.
- Needs review list: `live.menu`/`jit.cellblock`-free — a plain `umenu` filled from `GET /captures?needs_review=true` every event and on boot; selecting an item shows reasons; "Mark reviewed" posts `/reviewed`.
- Device type: Max Audio Effect, placed on the Master track of the user's default Live set template.

### 2.5 Confidence model (exact, initial thresholds)

Signals (from `extract_signals` over the analyzed segment):
- `t_bt` = 60 / median(diff(beats_bt)), beats from Beat This! `File2Beats(checkpoint_path="final0", dbn=False)`; `n_beats` = len(beats_bt); `cv` = std(diff(beats_bt)) / mean(diff(beats_bt)).
- `t_es`, `c_es` = Essentia `RhythmExtractor2013(method="multifeature")` bpm and confidence (0–5.32).
- `k_sk`, `p1`, `p2` = S-KEY: softmax of the mean of the 24 ChromaNet logits; top-1 label and top-2 probabilities (wrapper calls `load_model_components` + forward pass directly; upstream `detect_key` returns only argmax).
- `k_es`, `s_es` = Essentia `KeyExtractor(profileType="edma")` key, scale, strength.
- `dur` = seconds of the analyzed segment with frame RMS > −50 dBFS.
- `t_meta`, `k_meta` from Samplette (may be null).

Helpers: `rel(a,b) = |a−b|/b`; `bpm_exact(a,b) = rel(a,b) ≤ 0.02`; `bpm_agree(a,b) = min(rel(a,b), rel(2a,b), rel(a/2,b)) ≤ 0.02`; `key_same(a,b)` tonic and mode equal; `key_rel(a,b)` relative major/minor.

**Fusion (design-doc rule, unchanged):**
- BPM: if `t_meta` and `bpm_agree(t_bt, t_meta)` → value = `t_meta`, source samplette; else value = `t_bt`, source analysis.
- Key: if `k_meta` and (`key_same` or `key_rel`)(k_sk, k_meta) → value = `k_meta`; else value = `k_sk`.

**Levels (each rule yields green/yellow/red; field level = worst; result level = worst of bpm and key).** Charter decision: octave errors and relative-key errors count as *wrong*, so any octave-only or relative-only agreement is at most yellow.

| id | rule | yellow if | red if |
|---|---|---|---|
| B1 | enough audio | dur < 30 | dur < 10 |
| B2 | enough beats | — | n_beats < 8 |
| B3 | estimators | bpm_agree(t_bt,t_es) and not bpm_exact (octave_ambiguous) | not bpm_agree(t_bt,t_es) and not (t_meta and bpm_exact(t_meta, either)) |
| B3b | estimators, meta tiebreak | not bpm_agree(t_bt,t_es) but t_meta exact-matches one | — |
| B4 | metadata | t_meta present and not bpm_exact(value_analysis, t_meta) | — |
| B5 | model score | c_es < 1.5 | c_es < 1.0 |
| B6 | steadiness | cv > 0.05 | cv > 0.10 |
| K1 | enough audio | dur < 30 | dur < 10 |
| K2 | estimators | key_rel(k_sk,k_es) (relative_ambiguous) | neither same nor rel, and k_meta does not equal either |
| K2b | estimators, meta tiebreak | neither same nor rel, but k_meta equals one | — |
| K3 | metadata | k_meta present and not key_same(k_sk, k_meta) | — |
| K4 | S-KEY margin | p1 − p2 < 0.15 | p1 − p2 < 0.05 |
| K5 | Essentia strength | s_es < 0.55 | — |

Candidates (runner-up shown when not green): BPM `[value, other of {t_es, 2·value, value/2} closest to t_es]`; key `[value, first of k_es≠value, S-KEY 2nd, relative(value)]`.

Display: green `85 BPM · D min`; yellow/red append `?` to each non-green field and show runner-up: `85 BPM? · D min / F maj?`. Red additionally gets the red clip color and, if B6 is red, `warp.markers` = every detected downbeat (beat-warp) instead of two markers.

Warp markers (4/4 assumed): `bar = 240/bpm`; `k = floor((clip_dur − downbeat_s)/bar)`, k ≥ 1; markers `(0, downbeat_s)` and `(4k, downbeat_s + k·bar)`; `sample_time` in seconds (to be confirmed by F2 spike).

Thresholds live in `thresholds.toml`; `crate-golden calibrate` sweeps each threshold on cached golden signals to minimize false-alarm rate subject to silent-error ≤ 5% (charter), writes a proposed file and a report; humans commit the change.

### 2.6 Alerts (R1, four channels)
- Clip color + `?` name: from `insert` payload (device).
- Needs review list: `needs_review=1` for any non-green capture; device list.
- macOS notification: `osascript -e 'display notification "<clip_name>: <reasons>" with title "crate-capture: review"'` via `subprocess.run` with argument list (no shell); failure logged at ERROR and recorded on the capture (`alert_errors`), never swallowed. Optional `ntfy_url` in config.
- Extension badge: background polls `GET /captures/{id}` every 1 s (≤ 90 s) after upload; badge `…` grey while queued/analyzing, `OK` green, `?` yellow, `!` red, `ERR` on failed/timeout.

### 2.7 Verified library facts (2026-12-20)
| Fact | Status |
|---|---|
| `beat-this` 1.1.0 on PyPI, pure-Python wheel, MIT; deps torch≥2, torchaudio, einops, rotary-embedding-torch, soxr; API `beat_this.inference.File2Beats(checkpoint_path="final0", device=…, dbn=False)` → `(beats, downbeats)`; also `Audio2Beats`; checkpoints auto-download on first use | verified (PyPI JSON + README) |
| `essentia` latest (2.1b6.dev1438, 2026-05) ships macOS arm64 wheels **only for cp314**; `2.1b6.dev1389` (2025-07) has cp312 wheels for macOS arm64 (macOS 15+) and manylinux x86_64; requires numpy≥1.25; license AGPL-3.0 | verified (PyPI); **pin `essentia==2.1b6.dev1389` for Python 3.12** |
| Deezer S-KEY: **not on PyPI** (PyPI `skey` is an unrelated package); poetry project, Python ^3.10, pins torch ~2.7, numpy ~2.2, nnAudio 0.3.3; checkpoint `skey/models/skey.pt` in repo; code MIT, **weights non-commercial research only**; `detect_key` returns argmax label only, logits reachable via `load_model_components` | verified (GitHub); install as `skey @ git+https://github.com/deezer/skey@<sha>` — poetry-core backend builds with uv: **unverified until F9** |
| torch 2.7.1 has cp312 macOS arm64 and Linux wheels | verified (PyPI) |
| fastapi 0.168.3, uvicorn 0.58.0 require Python ≥3.11; soundfile 0.14.0 arm64 wheel; mir_eval 0.8.2 MIT | verified (PyPI) |
| WXT 0.21.5 on npm | verified; offscreen as unlisted HTML entrypoint: standard WXT pattern, unverified in this repo |
| `chrome.tabCapture.getMediaStreamId` from SW usable in offscreen doc (Chrome 116+); needs prior user invocation; capture mutes tab (play back via AudioContext); ID single-use, expires in seconds; capture survives same-tab navigation | verified (Chrome docs) |
| Keyboard command counts as "user invoked the extension" for tabCapture | likely (activeTab semantics); **verify in F5**; popup Arm button is the guaranteed path |
| LOM: `ClipSlot.create_audio_clip(path)` absolute path, audio tracks only; `Song.create_audio_track(index)`, −1 = end; `Clip.add_warp_marker` (warped audio clips only; BPM range 5–999), `warp_markers` get (Live 11+), `warping` set is deferred internally, `warp_mode` 0=Beats, `color` snaps to palette, `file_path`, `gain` | verified (docs.cycling74.com LOM pages); **dict argument format of `add_warp_marker` from classic `js` and `sample_time` unit: unverified → F2 spike** |
| Live 12 bundles Max with Node v20 (forum, Cycling '74 staff); Node ≥18 has global `fetch` | Node 20 for Live 12 verified via forum; Live 12.4.16's exact Node version unverified (F2 prints `process.version`) |
| uv 0.14.0, Node 24.13 on the user's Mac | verified locally |

## 3. Feature breakdown

Sizing: one developer, one sitting. "Mock" = develop against `contracts/examples`.

**F0 Scaffold + contracts.** Monorepo dirs, `Makefile` stubs, `service/pyproject.toml` (uv, Python 3.12, deps pinned as in 2.7, Linux torch from the PyTorch CPU index via `[tool.uv.sources]` marker), `wxt init` TS project, `device/` skeleton, `contracts/*.schema.json` + examples, `docs/contract.md`. Deps: none. AC: `uv sync` and `npm ci && npx wxt build` succeed on the Mac; each schema validates its examples (one pytest + one vitest test load them); `.gitignore` excludes library/audio.

**F1 CI workflows (base).** `ci-service.yml` (ubuntu-latest, `astral-sh/setup-uv`, ruff, pytest -m "not slow"), `ci-extension.yml` (Node 24, `npm ci`, `tsc --noEmit`, vitest, `wxt build`, upload zip artifact), `ci-device.yml` (`node --test device/test`, ES5 syntax check of `device/src/js` via `acorn --ecma5`); path filters; concurrency cancel. Deps: F0. AC: all three green on a PR; a deliberately failing test turns the PR red; required checks set on `main` via `gh api`.

**F2 Device LOM spike + executor (M1).** Build `CrateCapture.amxd` with `node.script` + `js lom.js`; executor for the op list; self-test button inserting `device/fixtures/click_120bpm_downbeat_0.5s.wav` and showing readback. Resolve `add_warp_marker` argument format and `sample_time` unit; print Node version. Deps: F0. AC: on the user's Mac, self-test creates a new track named `Self Test`, clip `120 BPM · C maj`, green, warping on, markers as planned; click track in sync for 8 bars at project tempo 97 BPM (different from 120); findings written to `docs/contract.md#lom`. Manual.

**F3 Device Node side.** `main.mjs` long-poll/ack/cursor/backoff, `plan.mjs`, status dot; fake LiveAPI recorder tests. Deps: F0 (contract), F2 for the op vocabulary (can start from 2.4 list). AC: `node --test` covers: plan from each example event equals golden ops; cursor persisted only after ack; events created while "Node down" (server stub) are all applied in order after restart; backoff on 5xx/ECONNREFUSED.

**F4 Device UI: analyze-in-Live + Needs review.** detail_clip observer, `live.drop`, `/analyze` call, panel, Apply, review menu, mark reviewed. Deps: F2, F3, F10 (mock until ready). AC: node tests for request/response mapping and Apply ops; SELFTEST.md items for select, drop, MIDI clip message, Apply idempotent, review list populated by a yellow event.

**F5 Extension capture core.** background commands (`arm`: Alt+Shift+A, `mark`: Alt+Shift+S toggles in/out per charter), offscreen doc, worklet ring buffer 180 s, passthrough playback, `wav.ts`, `ring.ts` with segment boundary, POST to service (mock server in tests). Deps: F0. AC: vitest: WAV header/length exact for known input, ring wrap-around correct, in/out frame math; Playwright (local, headed Chrome with `--allowlisted-extension-id` if needed) on `tests/e2e/test-tone.html`: hotkeys produce a POST whose region length is within ±50 ms of the marked span; tab audio still audible (AudioContext connected). If only one mark pressed within 60 s → region = last 30 s.

**F6 Samplette metadata scraper.** content script + `scrape.ts` + track-change detection (YouTube id change → `segment_boundary` message). Deps: F0. AC: 5 saved Samplette pages (saved by the developer with the browser tool, sanitized, committed as fixtures) → exact expected JSON; missing required fields produce `warnings`, never throw. Selector table in one file.

**F7 Extension upload, retry, badge, popup.** IndexedDB retry queue (store blob + meta before POST, delete on 2xx; retry every 30 s and on startup), status polling, badge, popup list. Deps: F5, F6, F8 (mock). AC: vitest with fake-indexeddb: service down → capture retained, sent after service up, exactly once (idempotent `client_capture_id`); badge states for each level and timeout.

**F8 Service core.** app, config, store (migrations), library write with fsync, `/captures` (+ idempotency, region cut), `/events` long-poll + ack, `/health`, Origin check, job worker with startup recovery, analysis stub returning a red "analyzer unavailable" result. Deps: F0. AC: TestClient tests for every endpoint and error code in 2.3; kill-during-job test (worker restarted → job re-run, event emitted once); 202 only after file exists on disk; long-poll returns within 100 ms of event insertion.

**F9 Analyzers (signal extraction).** `beats.py`, `essentia_x.py`, `skey_x.py`, `extract.py`, synthetic generator (click tracks at 70/85/96/120/140/174 BPM with accented downbeats; I–IV–V–I triad progressions with bass in 6 keys incl. minors; 20 s and 60 s variants). Deps: F0. AC: `pytest -m slow` on synthetic: t_bt within 1% on clicks; downbeat within 50 ms; k_sk or k_es equals synthetic key on ≥ 5/6 progressions; Signals JSON round-trips; models load once per process; extraction of 180 s stereo ≤ 15 s on the Mac (measured, recorded). Records whether S-KEY git install works under uv; if not, vendors `skey/` (MIT code + weights file) under `service/third_party/skey`.

**F10 Scoring + fusion (pure, R1 core).** `keys.py`, `scoring.py`, `insert.py`, `thresholds.toml`, `docs/confidence.md`. Deps: F0. AC: table-driven tests for every rule row in 2.5 (each threshold boundary both sides), every fusion branch, display strings, candidates, warp-marker math; property test: no `Result` without levels; dur < 30 ⇒ never green; octave-only or relative-only agreement ⇒ never green.

**F11 Pipeline + alerts + /analyze.** Wire F9+F10 into jobs; `/v1/analyze`; alerts module; event emission with insert payload. Deps: F8, F9, F10. AC: e2e pytest (slow): POST synthetic capture → `capture.insert` event with valid payload; yellow result → `osascript` invoked with expected args (subprocess mocked) and `needs_review=1`; notification failure recorded on capture and logged at ERROR; `/analyze` on a 4-min file ≤ 30 s.

**F12 Golden harness + calibration + gate.** `crate-golden` CLI: `add <capture_id>` (copy into `~/Music/crate-capture/golden/`), `label` (loops clip with `afplay`, tap-tempo with Enter, shows candidates, writes `labels.csv`), `extract` (→ `signals.jsonl`), `eval` (mir_eval tempo + key, silent-error, false-alarm, per-class counts, exact-binomial 95% upper bound, calibration table), `calibrate`; `golden-gate.yml` runs `eval` on committed signals. Deps: F9 (Signals format), F10. AC: gate fails when silent-error > 5% or greens < 30 (reports "insufficient evidence" → provisional mode gates synthetic at 0 wrong-but-green, per charter); mutation test: a test loads a thresholds file with all thresholds relaxed and asserts the gate exits non-zero on the synthetic+mutated fixture set; report artifact uploaded.

**F13 Sync folder (R6).** Background thread copies capture dir to `sync_dir/<id>/` with sha256 verify; retries every 60 s when dir missing; `synced_at` on capture. Deps: F8. AC: pytest: sync dir absent → capture/insert latency unchanged (< 5% delta in test), later appears → all pending copied, checksums match; 20-capture test.

**F14 Install + launchd + docs.** `install.sh` (uv sync --frozen, writes config if absent, renders plist with absolute venv path, `launchctl bootstrap gui/$UID`, waits for `/health`), `uninstall.sh` (`bootout`), `make smoke`, `docs/setup.md` one page, `docs/testing.md` milestone test guide. Plist: `RunAtLoad`, `KeepAlive`, logs in `~/Library/Logs/crate-capture/`, `ProgramArguments=[<repo>/service/.venv/bin/crate-capture-service]` (no network at boot). Deps: F8. AC: `plutil -lint` in CI; on the Mac: install → health ok; `kill -9` → back within 10 s; uninstall leaves library untouched.

**F15 Release workflow.** `release.yml` on tag `v*`: run all CI, `wxt zip`, attach extension zip + `device/CrateCapture.amxd` + calibration report to a GitHub Release. Deps: F1. AC: pushing `v0.0.1-rc1` produces a release with 3 assets.

**F16 Integration + smoke (M-all).** `scripts/smoke.sh`, `send_event.py`, Python fake device consumer for CI e2e (capture → event → ack → status `inserted`), assurance checklist across extension → service → Live. Deps: F3, F7, F11, F14. AC: CI e2e green; manual end-to-end on the Mac: hotkey on Samplette → track in Live within 20 s of out-mark, flagged correctly.

Parallel waves (3–5 devs):
- Wave 0: F0 (single dev; ~1 sitting).
- Wave 1: F1, F2, F5, F8, F9, F10 (F2/F9/F10 are the critical risk items; F6 can join if a 6th slot is free).
- Wave 2: F3, F6, F11, F12, F13.
- Wave 3: F4, F7, F14, F15.
- Wave 4: F16, release.

## 4. Delivery and rollout

Build order follows risk, not milestones: Live API (F2), analysis quality (F9/F10) and capture (F5) first because each can invalidate the design; plumbing (F8) alongside because everyone integrates against it.

Ship order (each is usable by itself on the Mac):
1. **M1** after F2+F3+F8: `scripts/send_event.py some.wav --bpm 90` → track appears in Live.
2. **M2** after F5+F6+F7: hotkey on Samplette → capture saved in library, badge shows status (analysis stub = red "unavailable", which is honest).
3. **M3** after F9–F12: real BPM/key/confidence; alerts; analyze-in-Live (F4).
4. **M4** F13 sync folder. F14 install throughout (from M1 on, the service runs under launchd).

Local install (user's Mac): `git clone`, `make install` → `uv sync --frozen`, `npm ci && wxt build`, launchd bootstrap; load unpacked `extension/.output/chrome-mv3` in `chrome://extensions`; drag `device/CrateCapture.amxd` onto the Master track and save as default set (Preferences → File/Folder → Save current set as default). `make smoke` proves service + device. Exact steps in `docs/setup.md`.

How the user tests each milestone: `docs/testing.md` lists per milestone one command or action and its expected visible result (e.g. M1: `make m1` inserts the 120 BPM click fixture at your project tempo; listen 8 bars with the metronome on). Device self-test button covers R4 readback.

Versioning and rollback: tags `vMAJOR.MINOR.PATCH`; GitHub Release carries extension zip and frozen .amxd. Rollback = `git checkout vPREV && make install` (service + extension rebuild) and drag the previous release's .amxd. SQLite migrations are additive only in v1 (new columns/tables, `user_version` bump), so older service versions still read the DB. Library files are never rewritten by upgrades. `thresholds.toml` changes are separate commits so they can be reverted alone.

CI cost: private repo, Linux runners only (macOS minutes are 10x on private repos — unverified current multiplier, check billing page); model tests `slow` run on push to main and nightly; Beat This checkpoint cached with `actions/cache` (cache path to be determined in F9).

## 5. Risks

1. **`add_warp_marker` / warping semantics from `js`** (deferred `warping` set, auto-generated markers, arg dict format, negative start). Contained: F2 spike day one; fallbacks in order: (a) remove auto markers then add ours; (b) service trims `clip.wav` to start exactly on the downbeat so only the end marker is needed; (c) AbletonOSC remote script (design doc backup).
2. **Thresholds uncalibrated → silent errors.** Contained: start strict (octave/relative ambiguity ⇒ yellow), gate in CI, `calibrate` only relaxes with evidence; provisional status until user labels exist (charter).
3. **S-KEY packaging/licensing** (no PyPI, torch ~2.7 pin, non-commercial weights). Contained: personal use only (fine for weights); vendor fallback; scoring works with Essentia only (K2/K4 become "missing estimator" ⇒ yellow) so S-KEY failure degrades confidence loudly, not silently.
4. **Ring buffer spans two Samplette tracks** (SPA next/previous) → mixed-song analysis, confidently wrong. Contained: content script emits segment boundary on YouTube-id change; service analyzes only the current segment; dur rule makes short segments yellow/red.
5. **Samplette DOM changes.** Contained: one selector table, fixture tests, `warnings` instead of exceptions; metadata is only a prior.
6. **Node for Max not running** (audio engine off, Live 11-era networking PSA). Contained: server-side event log; device catches up from cursor; device status dot.
7. **Essentia Python pin** (cp312 only on an older dev build). Contained: pin dev1389; escape hatch is Python 3.13 (dev1389 has cp313 too).
8. **tabCapture gesture rules on hotkey.** Contained: popup "Arm" button is always valid; hotkey arm is a convenience verified in F5.

## 6. Open questions for the leader

1. **Long-poll + server-side durable log instead of WebSocket + device-side queue.** Same user-visible behaviour, stronger R9 (survives Live restarts), zero npm deps in the frozen device. Accept as the R9 mechanism?
2. Golden set: commit `labels.csv` + `signals.jsonl` (no audio) and run the CI gate on cached signals; full-model re-extraction is local (`make golden`) and in nightly on synthetic only. Acceptable evidence for R8 "golden-set gate in CI"? (Alternative: self-hosted runner on the user's Mac — more realism, more setup.)
3. Python 3.12 with `essentia==2.1b6.dev1389` vs moving to 3.13. I recommend 3.12 + pin.
4. Clip region: keep exactly the user's in/out (current) or snap in-point back to the nearest detected downbeat? Snapping makes warping trivially right; I recommend exact region by default, snapping as a device toggle later.
5. Live insertion point: end of track list (current) vs after the selected track.
6. Metadata fallback (GetSongBPM) needs an API key/account → deferred out of v1 unless the user wants it (charter: accounts need the user).
