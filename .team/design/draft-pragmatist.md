# Draft: pragmatist lens (simplest design that meets the charter and ships fastest)

Author: architect (pragmatist). Round 3 (revised after critique). See "Changed after critique" at the end.
Inputs: `.team/charter.md` (full decision log through the round-3 entries), `.team/inputs/design-doc.md`, `.team/quality/*`, `.team/design/spike-deps.md`, the robustness and skeptic drafts and critiques.

## 1. Approach

- **Three local processes, one contract, few dependencies.** Extension (WXT/TS) → service (Python 3.12, FastAPI, stdlib SQLite) → M4L device (Node for Max on Node 22, no npm deps, plus a thin Live API script). There is no broker and no WebSocket.
- **The service is the brain and the ledger.** It owns:
  - durable storage before acknowledging a capture;
  - segmentation of the uploaded whole ring buffer;
  - analysis in a crash-isolated subprocess with an attempt counter;
  - scoring, fusion and warp math;
  - an event log with a **server-owned cursor**, a single-inserter lease and a stale-to-Inbox rule.

  The device pulls events over HTTP long-poll and acks after reading back what it did in Live.
- **Slow signal extraction is split from a pure scorer.** Every capture stores its raw signals. The R1 gate in CI scores committed signal snapshots plus labels on Ubuntu, so CI needs no audio and no self-hosted runner. Re-extraction happens locally (`make golden`).
- **Green is rules-based and marked "calibrating" until the golden gate passes on real labels** (user decision). Labels grow from normal use: Needs-review fixes, one audit for every five greens, and a small labeling page prefilled from Samplette/Discogs metadata.
- **De-risk Live first.** F2 (LOM spike and op executor) starts on day one. The clip file starts on the downbeat, so warping needs only one marker that carries real risk.

## 2. Components and interfaces

### 2.1 Monorepo layout

```
crate-capture/
├── Makefile                      # install, dev, test, golden, smoke, m1, uninstall
├── contracts/                    # accepted (decision log)
│   ├── capture-meta.schema.json  result.schema.json  event.schema.json
│   ├── review.schema.json        error.schema.json
│   └── examples/{valid,invalid}/*.json   # loaded by pytest, vitest and node:test
├── extension/                    # WXT 0.21.x + TypeScript, MV3
│   ├── wxt.config.ts             # manifest `key` (stable id), permissions, commands
│   ├── entrypoints/
│   │   ├── background.ts         # SW: arm, commands, offscreen lifecycle, outbox uploader (alarms), badge
│   │   ├── offscreen/{index.html,main.ts}  # USER_MEDIA only; passthrough; worklet; snapshot → WAV → outbox
│   │   ├── samplette.content.ts  # metadata scrape + track-change timeline events
│   │   └── popup/                # Arm, status, outbox (pending/dead + Download WAV), calibrating badge
│   ├── public/ring-worklet.js    # ring buffer 180 s, dropout counter
│   ├── lib/{wav.ts,ring.ts,timeline.ts,scrape.ts,outbox.ts,api.ts}   # pure, unit-tested
│   └── tests/{unit,fixtures/pages,e2e/test-tone.html}
├── service/                      # Python 3.12, uv
│   ├── pyproject.toml            # requires-python ">=3.12,<3.13"; torch==2.7.*; essentia==2.1b6.dev1389; beat-this==1.1.0
│   ├── uv.lock
│   ├── third_party/skey/         # vendored Deezer S-KEY inference files + skey.pt, MIT LICENSE kept, SHA 80d9590
│   ├── models/manifest.toml      # beat_this final0: url + sha256 (+ release-asset mirror)
│   ├── src/crate_capture/
│   │   ├── app.py  config.py  models.py(pydantic)  store.py(sqlite)  library.py
│   │   ├── events.py             # log, server cursor, lease, stale rule, long-poll waiters
│   │   ├── worker/{supervisor.py, child.py}   # subprocess, attempts, timeout
│   │   ├── audio/{io.py, segment.py}          # one decode path; segment selection
│   │   ├── estimators/{beat_this.py, essentia_rhythm.py, essentia_key.py, skey.py, signals.py}
│   │   ├── scoring/{agree.py, fuse.py, rules.py, naming.py, warp.py}   # pure
│   │   ├── thresholds.toml       # only place for constants; has `version`
│   │   ├── alerts.py  sync.py  reviews.py  audit.py
│   │   ├── web/label.html        # labeling page served at /label (no build step)
│   │   └── golden/cli.py         # crate-golden: snapshot, eval, calibrate, accept, export
│   ├── golden/
│   │   ├── labels.csv            # user labels (gold)
│   │   ├── silver.csv            # metadata-derived labels (reported, never gated)
│   │   ├── snapshots.jsonl       # Signals per clip + analyzer_version (no audio)
│   │   ├── baseline.json         # per-clip outcome of last accepted run
│   │   └── synthetic/make.py     # deterministic fixtures, generated at test time
│   └── tests/{unit,contract,integration,chaos}
├── device/
│   ├── CrateCapture.amxd         # dev: unfrozen, loads device/src from the repo
│   ├── src/
│   │   ├── node/main.mjs         # long-poll, hello/lease, ack, analyze, reviews, UI model
│   │   ├── node/plan.mjs         # event → ops[] (pure)
│   │   └── live/lom.js           # Live API op executor + readback + self-test (v8 if LiveAPI works there, else js; F2 decides)
│   ├── test/*.test.mjs           # node:test, Node 22, FakeLom
│   ├── fixtures/click_120_downbeat0.wav   # generated by make; git-ignored
│   └── SELFTEST.md
├── scripts/
│   ├── install.sh  upgrade.sh  rollback.sh  uninstall.sh
│   ├── launchd/io.cratecapture.service.plist.tmpl
│   ├── send_event.py             # M1 driver
│   └── smoke.sh
├── docs/{setup.md, contract.md, confidence.md, testing.md, live-api-notes.md, calibration-report.md}
└── .github/workflows/{ci.yml, golden.yml, nightly-macos.yml, release.yml}
```

### 2.2 Runtime and storage

- **Service binding.** `127.0.0.1:47390`, path prefix `/v1`. It runs from `~/Library/Application Support/crate-capture/current` (a symlink to `releases/<tag>`), never from the dev working tree.
- **Origin check.** A request whose `Origin` header is present and is not `chrome-extension://<pinned id>` gets 403 `forbidden_origin`. The id is pinned by the manifest `key`. Node and curl send no Origin.
- **Library.** Write-once, append-only, never inside iCloud. `install.sh` refuses a library path under `~/Music/library`. Layout is `~/Music/crate-capture/library/YYYY/MM/<capture_id>/`, containing:
  - `buffer.wav`: the whole uploaded ring buffer;
  - `region.wav`: exact user in/out;
  - `clip.wav`: starts on the first downbeat at or after `in`, ends at `out`. Live loads this file;
  - `meta.json`;
  - `analysis-<n>.json`: append-only.
- **Database.** SQLite at `~/Library/Application Support/crate-capture/state.db`, WAL mode, `synchronous=FULL`. Migrations are additive only and tracked with `PRAGMA user_version`. The database is only an index: `crate-capture reindex` rebuilds it from the library.
  - `captures(id, client_capture_id UNIQUE, state, level, needs_review, attempts, created_at, updated_at, error, synced_at, sha256, audit_requested)`
  - `events(seq INTEGER PK AUTOINCREMENT, type, capture_id, target_instance NULL, payload JSON, created_at, acked_at, ack_status)`
  - `device_cursor(role PRIMARY KEY, seq, lease_instance, lease_seen_at)`: owned by the server and advanced only by acks
  - `reviews(id, capture_id NULL, path NULL, source, bpm_verdict, true_bpm, key_verdict, true_key, downbeat_ok, created_at)`
- **Durability.** Write to `tmp/`, check sha256 and parse the WAV header against `meta`, fsync, rename, commit the database row. Only then return 202. A crash leaves only a tmp file, which is swept on start.

### 2.3 HTTP API (service)

Errors use `{"error":{"code":"snake_case","message":"…","retryable":bool}}`.

| Method + path | Request | Success | Errors |
|---|---|---|---|
| `GET /v1/health` | — | 200 `{ok, version, models_ok, worker_ok, queue_depth, unacked_events, inserter_seen_s, calibrating}` | — |
| `POST /v1/captures` | multipart: `audio` (WAV of the **whole ring buffer**, PCM float32 or s24), `meta` (`capture-meta/1`) | 202 `{id, state:"queued"}`. A repeated `client_capture_id` with the same sha returns 200 with the same body. | 400 `invalid_meta` (no retry), 403 `forbidden_origin`, 409 `id_conflict` (same id, different sha), 413 `too_large` (>300 MB), 415 `unsupported_audio`, 422 `sha_mismatch` (retry), 507 `disk_low` (<2 GB, retry) |
| `GET /v1/captures/{id}` | — | 200 `Capture` | 404 `not_found` |
| `GET /v1/captures?needs_review=true&limit=50` | — | 200 `{captures:[…]}` | — |
| `POST /v1/reviews` | `review/1` (see below) | 201 `{id}`. A review clears `needs_review` and writes a label. | 400, 404 |
| `POST /v1/captures/{id}/redeliver` | `{}` | 202 (re-appends `capture.insert`) | 404 |
| `POST /v1/analyze` | `{request_id, path, instance}` | 202 `{request_id, state:"queued"}`. The result arrives as an `analysis.result` event targeted at `instance`. A cache hit on (realpath, size, mtime, analyzer_version) returns 200 with `Result` directly. | 404 `file_not_found`, 415 |
| `GET /v1/events?role=inserter\|observer&instance=<uuid>&after=<seq>&timeout=25` | — | 200 `{events:[…], lease:"inserter"\|"observer"}`. The server starts from `max(after, server_cursor[role])`, returns as soon as ≥1 event exists, otherwise `[]` at the timeout. | 400 |
| `POST /v1/events/{seq}/ack` | `{instance, status:"inserted"\|"duplicate"\|"inboxed"\|"failed", readback?, error?}` | 200. Advances `server_cursor` only for the lease holder. `failed` marks the capture red (`insert_failed`), alerts, and leaves it redeliverable. | 404, 409 `not_lease_holder` |
| `GET /label`, `GET /v1/label/queue` | labeling page and its queue | 200 | — |

**Lease.** Only one instance holds the `inserter` lease. It goes to the most recent poller with `role=inserter`, and a holder silent for more than 60 s loses it. Other instances receive only events targeted at them (`analysis.result`) and review-list changes. They never get `capture.insert`.

**Stale rule.** A `capture.insert` older than `stale_after_s` (default 900) at delivery carries `"stale": true`. The device puts it in its Inbox, acks `inboxed`, and the user inserts it with one click.

**`capture-meta/1`** (extension → service):
```json
{
  "schema": "capture-meta/1",
  "client_capture_id": "uuidv7",
  "captured_at": "2026-12-20T22:10:00Z",
  "audio": {"sha256": "hex", "sample_rate": 48000, "channels": 2, "format": "f32", "frames": 8640000},
  "region": {"in_frame": 7200000, "out_frame": 8400000, "marked_with": "hotkey|popup|last30"},
  "timeline": [
    {"frame": 0, "kind": "track", "youtube_id": "abc", "title": "...", "artist": "..."},
    {"frame": 4100000, "kind": "track", "youtube_id": "def", "title": "...", "artist": "..."},
    {"frame": 5000000, "kind": "seek", "video_t": 41.2},
    {"frame": 5200000, "kind": "pause"}, {"frame": 5300000, "kind": "play", "rate": 1.0}
  ],
  "capture_health": {"dropped_quanta": 0, "buffer_filled_s": 180.0},
  "samplette": {"title": "…", "artist": "…", "year": 1972, "youtube_id": "def",
                "key": "D minor", "tempo": 85.0, "scraper_version": 1, "warnings": []}
}
```
Track events come from the Samplette top frame in v1. Seek, pause, play and rate events come from F18, a later YouTube-frame script. When those are absent the timeline simply lacks them.

**`Result` (`result/1`)**. `level` is required and non-null on every dimension:
```json
{
  "schema": "result/1",
  "analyzer_version": {"service":"0.1.0","beat_this":"1.1.0/final0","skey":"80d9590","essentia":"2.1b6.dev1389","thresholds":"2026-12-21a"},
  "segment": {"start_s": 98.1, "end_s": 180.0, "active_s": 79.4, "bounded_by": ["track", "end"]},
  "bpm":  {"value": 174.0, "source": "samplette", "level": "yellow", "candidates": [174.0, 87.0],
           "reasons": ["octave_with_meta"], "signals": {"t_bt": 87.01, "t_es": 173.9, "c_es": 3.55,
           "drift": 0.006, "jitter": 0.01, "phase_jumps": 0, "n_beats": 118, "t_meta": 174.0}},
  "key":  {"value": {"tonic": 0, "mode": "major", "label": "C major"}, "source": "analysis", "level": "green",
           "candidates": ["C major", "A minor"], "reasons": [],
           "signals": {"sk_top": [["C major", 0.62], ["A minor", 0.11]], "sk_margin": 0.51, "sk_vote": 0.86,
                       "es_edma": ["C major", 0.81], "k_meta": null}},
  "downbeat": {"level": "green", "spacing_mode": 4, "spacing_share": 0.93, "first_s": 0.0},
  "level": "yellow",
  "calibrating": true,
  "display": {"track_name": "Artist – Title", "clip_name": "174 BPM? (87) · C maj"},
  "grid": {"beats_s": [0.0, 0.345], "clip_offset_s": 0.212}
}
```
Times in `grid` are relative to `clip.wav`.

**`Event` (`event/1`)**, type `capture.insert`:
```json
{"seq": 17, "type": "capture.insert", "capture_id": "cap_…", "created_at": "…", "stale": false,
 "payload": {"clip_path": "/Users/…/clip.wav", "track_name": "…", "clip_name": "…",
   "level": "yellow", "calibrating": true, "audit": false, "color_rgb": 16770560,
   "warp": {"mode": 0, "markers": [{"beat_time": 0.0, "sample_time": 0.0},
                                    {"beat_time": 64.0, "sample_time": 22.069}]},
   "reasons": ["octave_with_meta"], "result_ref": "analysis-1.json"}}
```
Other event types: `analysis.result` (targeted), `review.changed`, `capture.failed`.

**`review/1`**:
```json
{"capture_id": "…", "source": "needs_review|audit|label_page",
 "bpm_verdict": "correct|wrong|double|half", "true_bpm": 87.0,
 "key_verdict": "correct|wrong|relative", "true_key": "A minor", "downbeat_ok": true}
```
`path` may replace `capture_id` for analyze-in-Live clips.

Colors are green `0x3DC300`, yellow `0xFFE600` and red `0xFF3636`; Live snaps each to its palette. Key labels use C, Db, D, Eb, E, F, F#, G, Ab, A, Bb, B. JSON stores `tonic` 0–11 plus `mode`.

### 2.4 Device internals

- **`main.mjs` (Node 22, built-in `fetch`).**
  - On load it creates an `instance` uuid, persisted per device instance, and polls `/events?role=inserter`.
  - It sends each event through `plan.mjs` to get ops, then hands them to `lom.js`. When it gets a reply it acks with the readback.
  - Its local state is only the UI model. The cursor lives on the server.
  - Fetch errors back off 1→2→5→10 s, and a status dot shows "service down".
- **Op vocabulary** (`plan.mjs` → `lom.js`, JSON):
  - `["find_clip_by_path", path]`: if found, the executor stops and replies `duplicate`.
  - `["create_audio_track"]`
  - `["set","$track","name",s]`
  - `["create_audio_clip","$slot0",path]`
  - `["set","$clip","warping",1]` followed by `["await_deferred"]`
  - `["remove_all_warp_markers"]`: reads `warp_markers` and calls `remove_warp_marker(beat_time)` for each. The LOM has no clear function, and the Auto-Warp preference may have added markers.
  - `["add_warp_marker",beat_time,sample_time]`, repeated
  - `["set","$clip","color",rgb]`
  - `["set","$clip","name",s]`
  - `["readback"]`: track name, clip name, color_index, warping and warp_markers
- **Ack rules.** The executor acks `inserted` only if the readback matches within 2 ms per marker. If any step after `create_audio_clip` fails, the clip stays, gets a `!` name suffix and red color, and the ack is `failed`.
- **Inbox.** Stale events are listed with Insert and Dismiss buttons.
- **Needs review list.** It is filled from `GET /captures?needs_review=true` on boot and on `review.changed`. Selecting an item shows its reasons and the Confirm/Fix controls: "correct", "×2", "÷2", choose from the candidate keys, or type a value. These post `/v1/reviews`.
- **Calibrating badge** (user decision). The panel shows "calibrating" while `calibrating=true`. When an `insert` has `audit=true`, the clip goes into an "Audit" section with the same Confirm/Fix controls. The clip stays green.
- **Analyze-in-Live (R5).**
  - `lom.js` observes `live_set view detail_clip` from a deferred context. Audio clips use their `file_path`. MIDI clips or no selection show "cannot analyze".
  - `live.drop` analyzes a dropped file.
  - Node sends `POST /analyze` and the result arrives on the event poll.
  - Apply runs the same ops except the `create_*` ones against the selected clip.
- **Placement.** Max Audio Effect on the Master track of the user's default set template. During development it is an unfrozen `.amxd` that loads `device/src`. It is frozen by hand at tag time; no `node_modules`.

### 2.5 Segmentation (service, `audio/segment.py`)

1. **Find the boundaries.**
   - Timeline `track` events, which mean the YouTube id changed.
   - Timeline `seek`, `pause` and `rate≠1` events, when F18 supplies them.
   - Silence runs ≥ 1.5 s, measured as 50 ms frames below −50 dBFS.
2. **Pick the segment.** Take the contiguous run that contains `[in_frame, out_frame]`. Cap it at 120 s, centred on the region and clamped to the run.
3. **Region spans a boundary.** If `[in, out]` itself crosses a boundary, the reason is `region_spans_boundary` → red. The clip is still inserted.
4. **Rate change.** A `rate≠1.0` inside the segment gives `playback_rate` → red.

### 2.6 Estimators (signals)

- **Audio decoding.** All audio is decoded once with soundfile, resampled with soxr, and passed to the models as arrays. torchaudio's I/O is never used.
- **Beat This!.** `Audio2Beats(checkpoint_path=<local final0>, device="cpu", dbn=False)`. Models load once in the worker child.
  - **Phase-jump handling.** Split the beat sequence wherever `|ibi − median_ibi| > 0.35·median_ibi`, which catches seeks the timeline missed.
  - **BPM.** `t_bt = 60 / slope` from a shared-slope least-squares fit of beat time against beat index across all pieces. Each piece gets its own intercept. Never use the median IBI.
  - **Other signals.**
    - `phase_jumps`: number of splits.
    - `jitter`: std of residuals divided by the period.
    - `drift`: coefficient of variation of the LS-fit BPM over consecutive 8-beat windows.
    - `n_beats`.
- **Downbeat spacing.** Measure the beat-count gaps between Beat This! downbeats. Record `spacing_mode` and `spacing_share`.
- **Essentia rhythm.** `RhythmExtractor2013(method="multifeature")`. `t_es` is the LS fit over `ticks`; never use its quantized `bpm`. `c_es` is its confidence.
- **S-KEY (vendored).** 20 s windows with a 10 s hop. A segment under 20 s is one window.
  - `p` is the mean of the window probabilities.
  - `sk_top` holds the top-2, and `sk_margin = p1 − p2`.
  - `sk_vote` is the share of windows whose argmax equals the top-1.
  - RSS budget: whole worker under 2 GB. This is acceptance-tested.
- **Essentia key.** `KeyExtractor(profileType="edma")` gives `es_edma` (key, strength). `temperley` and `bgate` are recorded but not scored.
- **Torch threads.** `torch.set_num_threads(2)`, and the worker child runs at `nice 10`.

### 2.7 Confidence model and fusion (exact; placeholders until calibration)

Helpers:
- `bpm_rel(a,b)` returns one of:
  - `same`: `|a/b − 1| ≤ 0.02`
  - `octave`: the same test passes at ratio 2 or ½
  - `third`: it passes at ratio 3/2 or 2/3
  - `different`: none of the above
- `key_rel(a,b)` returns `same`, `relative`, `fifth`, `parallel` or `other`.

**Fusion (value).** The charter rule, with the logged octave decision:
- **BPM.**
  - If `t_meta` exists and `bpm_rel(t_bt, t_meta) ∈ {same, octave}`, the value is `t_meta` (source samplette).
  - Otherwise the value is `t_bt`.
  - If `t_bt` is missing, fall back to `t_es` with reason `model_fallback`.
- **Key.**
  - If `k_meta` exists and `key_rel(sk1, k_meta) ∈ {same, relative}`, the value is `k_meta`.
  - Otherwise the value is `sk1`.
- **Grid.** It is always built from the **measured** beats. When the value is octave-related to `t_bt`, the warp maps each measured beat to 2 or ½ Live beats, so the name and the warp agree. Both numbers are shown.

**Levels.** Green is a conjunction; red has explicit conditions; everything else is yellow. Each dimension's level is the worst of its rules. The clip level is the worst of BPM, key and downbeat (the logged decision: downbeat doubt caps at yellow), plus the system rules.

| Dimension | Green iff ALL | Red iff ANY | Reason codes (yellow unless noted) |
|---|---|---|---|
| BPM | `active_s ≥ 30` ∧ `bpm_rel(t_bt,t_es)=same` ∧ `c_es ≥ 1.5` ∧ `drift ≤ 0.02` ∧ `phase_jumps ≤ 1` ∧ (no `t_meta` ∨ `bpm_rel(t_bt,t_meta)=same`) | `active_s < 10` ∨ `n_beats < 8` ∨ (`bpm_rel(t_bt,t_es) ∈ {third,different}` ∧ no meta matching either) ∨ `drift > 0.05` ∨ playback rate ≠ 1 | `short_audio`, `octave_ambiguous`, `octave_with_meta`, `est_disagree_meta_resolved`, `low_beat_conf`, `drift`, `phase_jumps`, `meta_disagree`, `model_fallback`; red: `too_short`, `est_disagree`, `drift_severe`, `playback_rate` |
| Key | `active_s ≥ 30` ∧ `key_rel(sk1,es_edma)=same` ∧ `sk_margin ≥ 0.08` ∧ `sk_vote ≥ 0.6` ∧ (no `k_meta` ∨ `key_rel(sk1,k_meta)=same`) | `active_s < 10` ∨ `sk_margin < 0.03` ∨ (`key_rel(sk1,es_edma) ∈ {fifth,parallel,other}` ∧ no meta matching either) ∨ key estimator failed | `short_audio`, `relative_ambiguous`, `relative_with_meta`, `low_margin`, `low_vote`, `est_disagree_meta_resolved`, `meta_disagree`; red: `too_short`, `very_low_margin`, `est_disagree`, `key_failed` |
| Downbeat | `spacing_mode ∈ {3,4}` ∧ `spacing_share ≥ 0.8` | — | `downbeat_unsure`: warp anchors on the first beat |
| System | — | analysis failed 3 attempts, `region_spans_boundary`, `insert_failed` | `capture_dropouts`, `alert_failed` |

Consequences of these rules (each is a unit test):
- Octave or relative agreement is never green, with or without metadata.
- Metadata can only lower a level.
- Under 30 s of audio is never green.
- No result exists without a level.

There are three calibration knobs while n < 150: `sk_margin_min` (0.08), `c_es_min` (1.5) and `drift_max` (0.02). Everything else is a fixed rule.

**Display.**
- Green: `85 BPM · D min`.
- A non-green dimension gets `?` and its runner-up, for example `174 BPM? (87) · D min / F maj?`.
- A system failure appends ` !` and uses `?? BPM · ?? key !` when there is no value.
- Track name: `Artist – Title`, falling back to `YouTube <id>`, then `Capture HH:MM`.

**Warp.** `clip.wav` starts on a downbeat, or on the first beat when `downbeat_unsure`.
- Two markers: `(0, 0.0)` and `(4k·m, k·bar_s)`.
  - `bar_s` is four measured beat periods.
  - `k` is the number of whole bars in the clip, at least 1.
  - `m` is the octave factor (1, 2 or ½).
- If `drift_severe`, there is one marker per measured beat instead.
- `sample_time` is in seconds. That unit and the dict argument form are settled by the F2 spike.

**Calibrating flag.** `calibrating = true` until `golden.yml` has passed on ≥ 30 gold-labelled greens. After that, `thresholds.toml` sets `calibrated = true` in the accepted commit.

**Audit sampler.** A green result gets `audit=true` with probability `audit_rate` (0.2, user decision). The draw is deterministic: `hash(capture_id) mod 5 == 0`, so tests can predict it.

### 2.8 Alerts (R1, four channels)

- **Clip color and `?` name.** Carried in the insert payload; readback proves them.
- **Needs review.** Set for any non-green capture; shown in the device list.
- **macOS notification.** `osascript` called with an argument list, at most one per 10 s, batched as "3 captures need review". A failure adds `alert_failed` to the capture and is logged at ERROR. F11 verifies that notifications show up from a LaunchAgent. If they don't, the fallback is `terminal-notifier` (Homebrew, $0).
- **Extension badge.** The SW polls `GET /captures?needs_review=true` and `/health` every 1 minute with `chrome.alarms`, and right after each upload.
  - It shows a red or yellow count of open reviews.
  - A grey number means pending outbox items.
  - A grey `!` means the service has been unreachable for more than 2 minutes.
  - The popup shows "calibrating".

### 2.9 Extension capture and outbox

- **Arm.** The user clicks the action button. The SW calls `getMediaStreamId`, creates the offscreen document with reason `USER_MEDIA`, and the offscreen page calls `getUserMedia`, then:
  - connects source → destination, because capture mutes the tab;
  - feeds the source to the worklet, which keeps a 180 s ring and counts dropped quanta.
- **Mark.** `Alt+Shift+S` toggles in and out. If out is pressed with no in, the region is the last 30 s. A global `Ctrl+Shift+9` option lets the user mark while Live is in front.
- **On out.**
  - Snapshot the ring, encode a float32 WAV and compute its sha256.
  - Write `{meta, blob}` to the IndexedDB outbox (`unlimitedStorage`) **before** any upload.
  - The offscreen page then tries an upload directly.
- **Retries.** The SW owns them: `chrome.alarms` every 1 min plus SW startup. It reads the outbox and backs off from 2 s up to 5 min.
  - Retryable: network errors, 5xx, 507 and 422.
  - Other 4xx results go to `dead`. The popup offers "Download WAV" and "Retry" for dead items.
  - A record stuck in `uploading` for more than 2 min resets to pending.
- **Duplicate safety.** The `client_capture_id` makes double uploads harmless.

## 3. Feature breakdown

Each feature is sized for one developer in one sitting. "Mock" means developing against `contracts/examples`.

| F | Feature | Deps | Scope | Acceptance criteria (testable) |
|---|---|---|---|---|
| **F0** | Scaffold + contracts | — | Directories; `pyproject` (verified pins: Linux uses the PyTorch CPU index through `[tool.uv.sources]`); vendored S-KEY; `wxt init`; device skeleton; all schemas with valid and invalid examples; `docs/contract.md` | `uv sync --frozen` and `npm ci && wxt build` succeed on the Mac; every valid example passes and every invalid one fails in pytest, vitest and node:test |
| **F1** | Base CI | F0 | `ci.yml` on Ubuntu with path filters: ruff + pytest `-m "not slow"`; tsc + vitest + `wxt build` (zip artifact); node:test on Node 22; `plutil`-free plist lint (`python -m plistlib`); caches for uv, npm and torch hub; required checks set via `gh api` | PR green in < 6 min; a deliberately failing test turns it red and blocks merge |
| **F2** | **Device LOM spike + executor (M1)** | F0 | `lom.js`: every op in 2.4, readback, self-test button; decide v8 vs js; `add_warp_marker` call form; seconds unit; interaction with Auto-Warp; deferred `warping`; `docs/live-api-notes.md` | On Live 12.4.16, the self-test inserts the 120 BPM fixture at project tempos 97 and 120: name, color and warping read back correctly; markers within 2 ms; in sync for 8 bars (ears + readback); a second run gives `duplicate` and no new track; signed SELFTEST.md rows |
| **F3** | Device Node side | F0 (F2 for op names) | `main.mjs` (poll, lease role, ack with readback, backoff, stale → Inbox), `plan.mjs` | node:test with FakeLom and a fake server: plan matches the golden ops for each example; ack only after readback; stale events go to the Inbox; observer role never runs inserts; a server restart mid-poll recovers |
| **F4** | Device UI: analyze-in-Live, Needs review, Inbox, audit | F2, F3 (mock F8/F13) | detail_clip observer, `live.drop`, panel, Apply, review and audit Confirm/Fix controls, calibrating badge | node tests for request/review mapping and Apply ops; SELFTEST rows: select, drop, MIDI clip shows message, Apply is idempotent, a yellow event fills the review list, an audit item posts a review |
| **F5** | Extension capture core | F0 | Arm, offscreen `USER_MEDIA`, passthrough, worklet 180 s ring + dropout counter, mark toggle + last-30 s rule, WAV f32 encode + sha, outbox write | vitest: ring wrap, frame math, WAV header byte-exact; Playwright with `--allowlisted-extension-id` on the test-tone page: tab stays audible, outbox record region length within ±50 ms, FFT peak within ±1 Hz; check whether arming via hotkey works and record the result |
| **F6** | Samplette scraper + track timeline | F0 | `scrape.ts`, content script, `track` timeline events to offscreen; selector table; check on samplette.io whether Samplette seeks within videos (input to F18 priority) | 5 saved pages give the exact expected JSON; missing fields give `warnings` and never throw; an SPA next-sample emits one `track` event with the new id |
| **F7** | Extension uploader, badge, popup | F5, F6 (mock F8) | SW alarms uploader, retry classes, dead-letter + Download WAV, badge, popup | fake-indexeddb + fetch mock: service down 10 min means all captures upload once, in order; a 400 goes to dead and the WAV is downloadable; SW killed mid-upload causes no duplicate; badge states for each level |
| **F8** | Service core + event log | F0 | API in 2.3 except `/analyze` worker wiring; store, library (atomic, write-once), Origin check, events with server cursor, lease, stale flag, long-poll waiters, `/redeliver`; analysis stub returning red `analyzer_unavailable` | TestClient covers every endpoint and error code; 202 only after the file is fsynced; replay after restart is intact; losing the client `after` still means no replay of acked events; two inserters means the older becomes observer; long-poll wakes < 100 ms after an event |
| **F9** | Estimators + segmentation | F0 | `audio/io.py`, `segment.py`, the four estimator wrappers per 2.6, model fetch with sha256 from the manifest | Synthetic: LS BPM within 0.1% at 70/92/128/174; a 174 BPM case documented if Beat This halves it; phase-jump fixture detected; segment selection is table-tested (track change, silence, region spanning a boundary); worker RSS < 2 GB on 180 s; extraction ≤ 10 s warm on the Mac; no network at analysis time |
| **F10** | Scoring + fusion + warp + naming (pure) | F0 | `scoring/*`, `thresholds.toml`, `docs/confidence.md` | Table tests: at least one case per reason code and per fusion branch; property tests for the four "never" consequences in 2.7; octave-with-meta gives the meta value, yellow, both numbers shown, warp from measured beats ×m; marker math within 1 ms; display strings exact |
| **F11** | Worker subprocess + pipeline + alerts | F8, F9, F10 | Supervisor/child (spawn, models warm, increment attempts before dispatch, 120 s timeout, nice 10, 2 threads); clip cutting aligned to the downbeat; `capture.insert` emission with audit flag; `/analyze` path; alerts with coalescing | Kill the child mid-job: job retried, exactly one event; a poison file fails after 3 attempts and a red event with `?? BPM` is still emitted; a notification is seen from launchd (manual, recorded); p95 ingest → event < 15 s for a 180 s buffer; 3 analyses while Live plays a busy set cause no audible dropouts (manual bench, recorded) |
| **F12** | Golden harness + gate | F9 (Signals format), F10 | `crate-golden snapshot/eval/calibrate/accept`; `golden.yml` on Ubuntu scores `snapshots.jsonl` + `labels.csv`; report with per-class counts, silent-error and false-alarm rates, Clopper–Pearson bound, calibration table, silver metrics in a separate section | The gate **fails** on each of: silent-error rate > 5% with ≥ 30 greens; any clip newly wrong-and-green vs `baseline.json`; green fraction < 0.3 (once ≥ 30 labels); snapshot `analyzer_version` ≠ current. Under 30 gold greens: "provisional" plus synthetic at 0 wrong-but-green; a mutation test (relaxed thresholds file) turns it red |
| **F13** | **Labeling + audit loop** | F8, F12 (mock F4) | `/v1/reviews` → `reviews` table; audit sampler (2.7); `/label` page (plain HTML+JS served by the service) that loops `clip.wav` in the browser with a metronome click at each BPM candidate and ×2/÷2, and a key reference drone for each key candidate. Buttons: correct / ×2 / ÷2 / tap tempo / pick key / skip. Queue order: needs_review, then audits, then unlabeled captures that have Samplette metadata, prefilled from it. `crate-golden export` turns reviews into `labels.csv` (gold) and metadata-only rows into `silver.csv`, and copies signals from each capture's `analysis-*.json` into `snapshots.jsonl` with no re-extraction | Over 200 simulated greens the audit rate is 20% ±5% and deterministic per id; a review posted from the page and one from the device both appear in the export; silver rows never count toward the gate; labeling 10 clips takes < 5 min in a bench run (timed, recorded) |
| **F14** | Sync folder (R6) | F8 | Background copy-out to `sync_dir/YYYY/MM/<id>/` (tmp + rename + sha check), retry every 5 min, `synced_at` | Folder absent during 20 captures: insert latency unchanged (< 5% delta); folder appears: all copied, checksums match; the sync never writes into the library |
| **F15** | Install, upgrade, rollback | F8 | `install.sh` (`git archive` tag → `releases/<tag>`, `uv sync --frozen`, model fetch, refuses a library path in iCloud, plist render, `launchctl bootstrap`, waits for `/health`, builds the extension to a stable path, copies the `.amxd` to the User Library and keeps the previous one), `upgrade.sh <tag>` (DB backup, symlink flip, `kickstart -k`, auto-revert if `/health` is not ok in 60 s), `rollback.sh`, `uninstall.sh` (keeps the library); `docs/setup.md`, `docs/testing.md` | Fresh-HOME install works end to end; upgrade then rollback keeps the DB intact; `kill -9` restarts the service within 10 s; plist lints; uninstall leaves the library alone |
| **F16** | Release + nightly | F1, F12 | `release.yml` on `v*`: CI + golden gate + extension zip + `.amxd` + calibration report + Beat This checkpoint mirror as a GitHub Release; `nightly-macos.yml` runs the estimator smoke on macOS arm64 | A tag `v0.0.1-rc1` produces a release with the assets; nightly is green on main |
| **F17** | E2E + chaos + end-to-end on the Mac | F3, F7, F11, F15 | Python fake extension and fake device in CI (real estimators on synthetic audio); kill the service during ingest, kill the child mid-analysis, kill the device before ack, service down 10 min; each capture ends in exactly one terminal state (inserted, inboxed, dead-letter with WAV, or failed + alert); manual: Samplette hotkey → track in Live | All scenarios green in CI with zero duplicate inserts; manual: track in Live < 20 s after the out-mark, flagged correctly; recorded in `.team/release/` |
| **F18** | (follow-up) YouTube-frame timeline | F6 | Content script in the YouTube embed frame (`all_frames`) emitting seek, pause, play and rate events | Deferred unless F6 finds that Samplette seeks within videos; then it moves into wave 3 |

**Parallel waves (3–6 developers).**

| Wave | Features | Notes |
|---|---|---|
| W0 | F0 | Unblocks everything |
| W1 | F2, F5, F8, F9, F10 (+F1 by the leader or a 6th developer) | F2, F9 and F10 are the risk items |
| W2 | F3, F6, F11, F12, F14 | |
| W3 | F4, F7, F13, F15 | F13 and F4 meet only at the `review/1` contract |
| W4 | F16, F17 | Then release |

## 4. Delivery and rollout

**Ship order.** Each step is usable on the Mac by itself:

1. **M1 (F2 + F3 + F8 + F15 skeleton).** `make m1` / `send_event.py some.wav` makes a track appear in Live. The user checks it with the self-test button and 8 bars of the metronome.
2. **M2 (F5–F7).** The Samplette hotkey saves the capture to the library, survives a service outage, and shows the badge. The analysis stub is honestly red.
3. **M3 (F9–F13, F4).** Real BPM, key and confidence; green marked "calibrating"; 1 in 5 greens audited; the labeling page; analyze-in-Live.
4. **M4 (F14).** The sync folder.
5. **Calibration exit.** Once ≥ 30 gold greens pass the gate: run `crate-golden accept` and commit `calibrated = true`, and the badge disappears.

**Local install.**
- Run `scripts/install.sh v0.x.y`. It installs the service under launchd, the extension build at the stable path `~/Library/Application Support/crate-capture/extension/current`, and the `.amxd` into the User Library.
- The user does three things once:
  1. Load unpacked in `chrome://extensions`.
  2. Drag the device onto the Master track and save the set as the default.
  3. Click Arm on Samplette.
- `make smoke` proves the service and device path.

**How the user tests each milestone.** `docs/testing.md` gives one action and one expected visible result per milestone, plus the SELFTEST.md checklist for the device.

**Rollback.**
- `scripts/rollback.sh` points `current` back to the previous release and runs `kickstart -k`.
- Additive-only migrations mean the older service reads the newer database.
- For the extension, reload from `extension/prev`. For the device, use the kept `CrateCapture-<prev>.amxd`.
- `thresholds.toml` changes are separate commits and can be reverted alone. The gate re-checks them against `baseline.json`.

**CI cost.** Ubuntu only on PRs. macOS runs nightly and on tags (10× minutes on private repos). No self-hosted runner.

## 5. Risks

1. **Live API quirks:** the `add_warp_marker` form, deferred `warping`, Auto-Warp markers, observer context, v8 LiveAPI. Contained by F2 on day one, a clip that starts on the downbeat, readback verification, and a failure that still lands as a red clip. Further fallback: AbletonOSC.
2. **Silent errors while calibrating** (green is rules-based before labels; user decision).
   - Conservative rules: octave or relative never green, metadata never raises a level, short or drifting audio never green.
   - The "calibrating" badge and the 1-in-5 audit both feed labels back into the gate.
   - The Clopper–Pearson bound is reported honestly.
3. **Mixed-song or scrubbed buffer.** Segmentation on track change and silence, phase-jump splitting in the BPM fit, `region_spans_boundary` → red; F18 if needed.
4. **Analysis vs Live's audio thread, and RAM.** Windowed S-KEY, a subprocess at nice 10 with 2 threads, an RSS budget and a dropout bench in F11.
5. **Dependency rot** (Python 3.12 / Essentia dev1389 / torch 2.7). Lock file, vendored S-KEY, Essentia behind two modules, and a nightly macOS smoke run.
6. **Model host outage.** sha256 manifest plus a release-asset mirror; no network at analysis time.
7. **Samplette DOM changes.** One selector table, warnings, and metadata used only as a prior.
8. **Licenses.** Essentia is AGPL and the S-KEY weights are non-commercial. Both are fine for this private, personal $0 tool. Revisit before any distribution or v2 cloud.

## 6. Open questions for the leader

1. **User's question: "use Discogs info as training data?"** My answer: yes as **silver** labels.
   - Silver labels prefill the labeling page and give coverage and false-alarm estimates.
   - They never count toward the silent-error gate. Discogs and AcousticBrainz values are partly Essentia's own output (skeptic A3), so agreement with them is close to self-agreement.
   - Gold labels come from the user confirming prefilled values by ear, which is fast with the page's metronome and drone. Please relay.
2. Calibration exit at ≥ 30 gold greens (charter), with the green floor at 0.3. Confirm.
3. Audit sampler: deterministic `hash(id) mod 5`, or random? Deterministic is testable; I recommend it.
4. Is F18 (YouTube-frame timeline) pre-approved to move into wave 3 if F6 finds that Samplette seeks within videos?

## Changed after critique

**Adopted** (source in brackets):
- **Server-owned cursor:** `server_cursor` is advanced only by acks from the lease holder; the client's `after` is just a hint. Single inserter lease with an observer role; stale → Inbox; `file_path` dedupe op before insert [robustness P1–P3, skeptic; decision log].
- **Analysis in a subprocess:** attempts are incremented before running; 3 strikes → failed, but a red clip is still inserted [robustness P4; decision log].
- **Async `/analyze`:** the result arrives as a targeted event, with a cache [robustness P5].
- **Extension outbox:** IndexedDB with `unlimitedStorage`; the SW owns retries via `chrome.alarms`; dead-letter with Download WAV; badge polls review lists on an alarm instead of per upload [robustness P6, P7; skeptic S1].
- **Warp-marker removal:** `clear_warp_markers` replaced with read-then-`remove_warp_marker`, because the LOM has no clear function [robustness P8].
- **Release dirs + `current` symlink, auto-revert upgrade:** the service no longer runs from the working tree [robustness P9].
- **BPM:** least-squares fit with phase-jump splitting; Essentia BPM from its ticks [skeptic E5, spike; decision log].
- **S-KEY:** windowed (20 s, 10 s hop) with a vote-share signal and an RSS budget; vendored [skeptic E3, E4; decision log].
- **Key thresholds:** margins 0.03/0.08 replace 0.15/0.05; a green floor added to the gate [robustness P11].
- **Downbeat:** spacing sanity check; downbeat doubt caps the clip at yellow and the warp anchors on the first beat [skeptic A13, robustness S4; decision log].
- **Clip file:** `clip.wav` starts on the downbeat; `region.wav` keeps the exact user region [robustness].
- **Segmentation:** whole buffer plus timeline uploaded; segmentation runs in the service (track change, silence, optional seek events) [skeptic A1; decision log].
- **Octave with metadata:** the metadata value is used, max yellow, both numbers shown; the warp still comes from measured beats × octave factor [decision log; skeptic's warp point].
- **Gate:** per-clip regression vs `baseline.json`; Clopper–Pearson bound; green floor; `analyzer_version` stamp check [skeptic, robustness].
- **Green while calibrating:** rules-based green with a "calibrating" badge plus a 1-in-5 audit (user decision). New labeling/audit feature F13 with a labeling page and silver labels from metadata.
- **Capture details:** capture-health dropouts, playback rate, global `Ctrl+Shift+9` mark option, `USER_MEDIA` only; library never in iCloud; unfrozen device during development; model sha manifest + mirror.

**Rejected or kept** (why):
- **WebSocket: kept long-poll.** The decision log chose it, and both critics now agree.
- **JSON-Schema → pydantic/TS codegen: rejected.** It adds a third toolchain. Hand-written types validated against the shared valid and invalid examples in all three test suites catch the same drift.
- **`doctor` with ≥ 10 checks and `reindex` UI: reduced.** `/v1/health` carries the key checks now; `reindex` stays as a CLI command. A full `doctor` is a follow-up once real failures show what to check.
- **Four spikes before any feature work: rejected.** The dependency spike is done. The LOM and tabCapture spikes are the wave-1 features F2 and F5. Node lifecycle no longer matters because the server-side log catches up.
- **Self-hosted runner: rejected.** The gate runs on committed snapshots on Ubuntu.
- **YouTube-frame content script in v1: deferred to F18.** It goes ahead only if F6 shows Samplette seeks within videos. Phase-jump splitting plus drift rules cover the gap safely: worse case is yellow, never wrong-green.
- **Classic ES5 `js` mandated: dropped.** F2 decides between v8 and js.
