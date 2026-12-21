# Draft: robustness lens (revised after critique)

Author: architect (robustness: failure modes, operability, observability, restarts, data safety, rollback)
Date: 2026-12-20. Round 3. Supersedes the round 1 draft. See §9 for what changed and what I rejected.

Inputs: `.team/charter.md` (including every decision-log line through "BPM = least-squares…"), `.team/inputs/design-doc.md`, `spike-deps.md`, `draft-pragmatist.md`, `draft-skeptic.md`, and both critiques of this draft.

---

## 0. Invariants (the acceptance frame for R9 and R1)

- **I1 No lost capture.** After the user's "out" mark, each capture ends in exactly one terminal state:
  - inserted in Live;
  - in the device Inbox;
  - dead-lettered in the extension, with "Download WAV";
  - service `failed`, with a red clip still inserted and an alert raised.
- **I2 No silent wrong answer.** Any failure or doubt makes the capture yellow or red with a reason code. Green requires an explicit set of conditions to all hold (§3.4). Metadata can only ever remove green.
- **I3 Idempotent delivery.** At-least-once delivery, made safe by a `file_path` scan in Live before any insert.
- **I4 Write-once audio.** Files are written temp → fsync → rename and never modified or moved. The library is never inside iCloud.
- **I5 One place to look.** `/v1/status` plus `crate-capture doctor`, and `capture_id` on every log line.

## 1. Approach

- **Durable handoffs.**
  - Extension: IndexedDB outbox.
  - Service: persists the WAV and metadata before it acks, then runs a SQLite job table and an event log.
  - Device: HTTP long-poll with a cursor owned by the server and advanced by acks. The latest hello wins the single inserter role.
- **One analysis worker subprocess** with an attempt counter that is incremented *before* each run. A poison file can never crash-loop the service, and model memory is isolated from the API process.
- **Measured analysis fixes from the critiques are in:**
  - BPM by least-squares fit;
  - S-KEY in 20 s windows (about 1.8 GB peak), with a vote share;
  - Essentia BPM from its ticks;
  - a downbeat-spacing check;
  - service-side segmentation of the whole uploaded buffer.
- **Confidence is a green conjunction.** Green only if every listed condition holds; explicit red conditions; everything else yellow. Every non-green carries reason codes. A property test proves that no octave, relative-key, short-audio or metadata-only case can be green.
- **v1 cuts to a minimal durability set** (the skeptic's list plus mine, §8). Everything else is a follow-up.

## 2. Components and interfaces

### 2.1 Monorepo layout

```
crate-capture/
├── contracts/                          # accepted (decision log)
│   ├── schemas/{capture-meta,capture-record,analysis,insert-command,event,ack,analyze-request,review,error}.v1.json
│   └── examples/{valid,invalid}/*.json # both test suites validate these; types are hand-written (no codegen in v1)
├── extension/                          # WXT 0.21.x + TS, MV3
│   ├── wxt.config.ts                   # manifest key (stable ID), permissions, commands
│   ├── entrypoints/
│   │   ├── background.ts               # arm, commands, offscreen lifecycle, outbox retry (alarms), badge
│   │   ├── offscreen/{index.html,main.ts}  # USER_MEDIA only; passthrough; worklet; WAV; first upload attempt
│   │   ├── samplette.content.ts        # metadata scrape + track-change (youtube id) events
│   │   └── popup/                      # status, outbox/dead-letter, needs review, diagnostics
│   ├── public/ring-worklet.js          # owns 180 s Float32 ring; counts dropped quanta; stamps frame index
│   ├── src/{outbox.ts,uploader.ts,wav.ts,scrape.ts,timeline.ts,uuidv7.ts,log.ts}
│   └── tests/{unit,e2e,fixtures/pages}
├── service/                            # Python 3.12, uv
│   ├── pyproject.toml / uv.lock        # requires-python ">=3.12,<3.13"; essentia==2.1b6.dev1389; torch 2.7.x;
│   │                                   # Linux torch from the PyTorch CPU index ([tool.uv.sources] marker)
│   ├── src/crate_capture/
│   │   ├── app.py  config.py  cli.py   # cli: serve | doctor | fetch-models | golden ...
│   │   ├── api/{captures,events,analyze,review,health}.py
│   │   ├── store/{db.py,migrations/,library.py}
│   │   ├── jobs/{queue.py,worker.py}   # one spawn subprocess, models loaded once
│   │   ├── audio/{io.py,segment.py,region.py}
│   │   ├── estimators/{beat_this.py,essentia_rhythm.py,essentia_key.py,skey.py,signals.py}
│   │   ├── scoring/{agree.py,fuse.py,bpm.py,key.py,downbeat.py,naming.py,warp.py,thresholds.toml}  # pure
│   │   ├── alerts.py  sync.py
│   │   └── models/manifest.toml        # url (mirrored as a GitHub release asset) + sha256
│   ├── vendor/skey/                    # S-KEY inference files + skey.pt at 80d9590; LICENSE + weights notice
│   ├── golden/{labels.csv,snapshots/,baseline.json,synthetic/make_synthetic.py}
│   └── tests/{unit,contract,integration,chaos}
├── device/                             # Max 9.1.5 in Live 12.4.16, Node 22.18
│   ├── CrateCapture.amxd               # dev: unfrozen, loads src/ ; release: frozen by hand (checklist)
│   ├── src/node/{brain.mjs,lib/*.mjs}  # long-poll, ack, Inbox, analyze, audits; zero npm deps
│   ├── src/live/actuator.js            # v8 (fallback js ES5 per F15): runs op list, read-backs, file_path scan
│   └── tests/                          # node:test on Node 22 with FakeLom
├── scripts/{install.sh,upgrade.sh,rollback.sh,uninstall.sh,send_event.py,launchd/com.cratecapture.service.plist.tmpl}
├── docs/{setup.md,operations.md,api.md,confidence.md,calibration-report.md,live-api-notes.md,testing.md}
└── .github/workflows/{ci.yml,golden.yml,nightly-macos.yml,release.yml}
```

### 2.2 Runtime paths and ports

| What | Where |
|---|---|
| Service | `127.0.0.1:47823`, loopback only |
| Library (immutable) | `~/Music/crate-capture/library/YYYY/MM/<capture_id>/`: `buffer.wav`, `clip.wav` (exactly the user's in/out region), `meta.json`, `analysis-<n>.json` (append-only). `install.sh` refuses a library path under `~/Music/library` |
| State | `~/Library/Application Support/crate-capture/`: `config.toml`, `state.sqlite` (WAL), `models/`, `releases/<ver>/`, `current` symlink, `backups/` |
| Logs | `~/Library/Logs/crate-capture/`: `service.jsonl` (10 MB × 5), launchd `stdout`/`stderr`, `device.jsonl` |

### 2.3 HTTP API (`/v1`)

Common rules:
- Any request with an `Origin` header other than `chrome-extension://<pinned id>` gets `403 FORBIDDEN_ORIGIN`. Node for Max and the CLI send no `Origin`.
- Errors look like `{"error":{"code","message","retryable"}}`.

| Endpoint | Contract | Errors |
|---|---|---|
| `POST /v1/captures` (multipart `meta` + `audio` = whole 180 s buffer WAV) | Persist (tmp → fsync → rename → DB commit), **then** `201 {capture_id, state:"received"}`. A repeat `capture_id` gets `200 {…, duplicate:true}` | `400 SCHEMA_INVALID`, `413 TOO_LARGE` (> 256 MB), `422 AUDIO_UNREADABLE` (WAV header or frames mismatch with meta), `503 NOT_READY`, `507 DISK_LOW` (< 2 GB). Retryable: 503, 507, network errors |
| `GET /v1/captures/{id}` | CaptureRecord | 404 |
| `GET /v1/captures?review=open` | Open yellow/red captures plus pending audits | — |
| `POST /v1/captures/{id}/review` | `{verdict:"confirmed"\|"corrected"\|"dismissed", bpm?, key?, source:"needs_review"\|"green_audit"}`. Written to the `labels` table | 404 |
| `POST /v1/captures/{id}/redeliver` | Re-queues the insert event (user deleted the track, or took it from the Inbox) | 404 |
| `GET /v1/events?after=<seq>&instance=<uuid>&timeout=25` | Long-poll (§2.4) | `400 BAD_CURSOR` |
| `POST /v1/events/{seq}/ack` | `{instance, status:"inserted"\|"duplicate"\|"inboxed"\|"failed", track_index?, warp_verified?, error?}` | `404`, `409 NOT_INSERTER` |
| `POST /v1/analyze` | `{path, region?}` → **synchronous** `200 analysis.v1`. Goes to the front of the worker queue. 60 s timeout; the device shows a spinner | `404 FILE_NOT_FOUND`, `415 UNSUPPORTED_AUDIO`, `504 ANALYSIS_TIMEOUT` |
| `GET /v1/health` | Liveness: `{ok, version}` | — |
| `GET /v1/ready` | DB, library, disk, models (sha) and worker checks → 200 or 503 with the failing check named | — |
| `GET /v1/status` | Queue depth per state, oldest pending age, inserter instance and last-seen time, unacked events, last 10 errors, sync backlog | — |

### 2.4 Event log and long-poll semantics

- **Storage.** Events live in SQLite: `events(seq PK AUTOINCREMENT, kind, capture_id, payload, created_at)`. The cursor lives in `cursors(role PK, seq, instance, last_seen)`. Events are kept 30 days.
- **Delivery.** `GET /v1/events` returns every `capture.ready` with `seq > max(after, cursors.device.seq)`. It returns at once if any exist, otherwise after `timeout` seconds with an empty list. **The server cursor is authoritative**: a lost or reset device state can never replay history.
- **Inserter = latest instance wins** (decision: single inserter). Each poll records `instance` as the current inserter. An ack from any other instance gets `409 NOT_INSERTER`; that device shows "another CrateCapture device is active" and stops inserting. There is no ping/pong.
- **Ack.** Sent only after the actuator has read back the result. `inserted`, `duplicate` and `inboxed` advance the cursor. `failed` also advances it, and the service marks the capture red (`INSERT_FAILED`), raises an alert, and allows `/redeliver`.
- **Stale events go to the Inbox** (decision log). A `capture.ready` whose `created_at` is older than `stale_after_min` (config) goes to the device Inbox and is acked `inboxed`. The default value is a UX call (Open Q1). The Inbox has an "Insert all" button, so the "dig for an hour, then open Live" workflow costs one click.

### 2.5 Schemas (abridged)

**capture-meta.v1**

```json
{ "schema":"capture-meta.v1", "capture_id":"<uuidv7>", "created_at":"…",
  "client":{"name":"extension","version":"0.1.0"},
  "audio":{"sample_rate":48000,"channels":2,"sample_format":"pcm_s24le","frames":8640000},
  "region":{"in_frame":7000000,"out_frame":8400000},
  "timeline":[{"frame":0,"youtube_id":"abc"},{"frame":5100000,"youtube_id":"def"}],
  "source":{"page_url":"…","youtube_id":"def","title":"…","artist":"…","year":1972,
            "samplette_key":"D minor","samplette_tempo":85.0,"scraper_version":"1","scrape_warnings":[]},
  "capture_health":{"dropped_quanta":0,"buffer_filled_s":180.0} }
```

`timeline` comes from content-script track-change messages, stamped by the worklet with the current frame index. Accuracy is about ±50 ms, which is fine for a segment boundary.

**analysis.v1**

```json
{ "schema":"analysis.v1",
  "analyzer_version":{"service":"0.3.0","beat_this":"1.1.0/final0","skey":"vendored-80d9590","essentia":"2.1b6.dev1389","thresholds":"2026-12-20b"},
  "calibration":"calibrating|verified",
  "segment":{"start_s":106.2,"end_s":180.0,"active_s":71.5,"cut_reasons":["TRACK_CHANGE"]},
  "bpm":{"value":174.0,"source":"samplette","candidates":[174.0,87.0],"level":"yellow",
         "reasons":["EST_OCTAVE_ONLY"],"signals":{"bt_bpm_ls":87.01,"es_bpm_ls":173.9,"es_conf":3.6,
         "ibi_cv":0.012,"drift":0.008,"n_beats":104,"meta_bpm":174.0}},
  "key":{"value":"C major","source":"skey","candidates":["C major","A minor"],"level":"green","reasons":[],
         "signals":{"skey_top":[["C major",0.41],["A minor",0.22]],"skey_margin":0.19,"skey_vote":0.83,
         "essentia":{"edma":["C major",0.74]},"meta_key":null}},
  "downbeat":{"anchor_s":0.412,"anchor":"downbeat|first_beat","level":"green","spacing_mode":4,"spacing_share":0.92},
  "warp":{"markers":[{"beat_time":0.0,"sample_time":0.412},{"beat_time":64.0,"sample_time":22.48}]},
  "level":"yellow",
  "audit":false,
  "display":{"track_name":"Artist - Title","clip_name":"174 BPM (87?) · C maj","color":"yellow"} }
```

**insert-command.v1** (the `capture.ready` payload): `{capture_id, file_path, track_name, clip_name, level, color_rgb, calibration, audit, reasons, warp, created_at}`.

### 2.6 Device

- **`brain.mjs`.** Long-poll loop with backoff 1 → 2 → 5 → 10 s on errors. Sends commands to the actuator one at a time, with a 15 s timeout. Also handles:
  - the Inbox (kept in `device-state.json`, written atomically; display state only, since the cursor is on the server);
  - `/analyze` calls;
  - the review list;
  - audit prompts.
- **Node restarts.** The status outlet watches for `terminated` → restart with backoff (5 tries per 5 min), then shows "Node stopped — click to restart". The service log holds events meanwhile (R9).
- **Actuator op list.** It first scans for an existing clip with the same `file_path`; if found it returns `duplicate` with no changes. Then:
  1. `create_audio_track(-1)`
  2. Set the track name.
  3. `create_audio_clip(file_path)`
  4. Set the clip name and color.
  5. Set `warping = 1` and re-read it after one deferred tick.
  6. Read `warp_markers` and `remove_warp_marker` each one. This clears Auto-Warp markers; **the LOM has no `clear_warp_markers`**.
  7. `add_warp_marker` for each planned marker.
  8. Read back `warp_markers` (within 2 ms).
  9. On failure after step 3, the clip stays; it is named with a `!` and colored red, and the ack says `warp_verified:false`.

  Every op runs deferred, never inside an observer callback (verify in F15).
- **Warp anchor.** Beat 0 sits at `anchor_s` inside the **exact user region** (`clip.wav` is not trimmed). Two open items for F15:
  - Whether audio before beat 0 is valid in Live (negative beats) is unverified.
  - Fallback if it isn't: set the clip `start_marker` to beat 0. If that also fails, the service writes `clip_aligned.wav` and the clip lands yellow with `WARP_FALLBACK`.

  Trimming is a fallback only, never the default (skeptic critique).

### 2.7 Extension

- **Arm.** The user clicks the action. Then `getMediaStreamId` → offscreen (`USER_MEDIA` only) → passthrough to `destination` → `AudioWorkletNode`.
- **Ring buffer.** 180 s × 2 ch at the context rate (about 69 MB). The worklet counts dropped quanta and stamps timeline frames.
- **Alt+Shift+S toggles in/out** (decision). "Out" snapshots the ring and encodes PCM24 WAV. It then **writes the outbox record to IndexedDB before** the first upload attempt, which comes straight from the offscreen document.
- **Outbox.** Uses `unlimitedStorage`. The SW owns retries: a `chrome.alarms` alarm every 1 min, plus the popup opening, with backoff capped at 5 min.
  - Records stuck in `uploading` for more than 2 min are reset to pending.
  - Non-retryable 4xx moves a record to `dead`; the popup offers "Download WAV" and "Retry".
  - The blob is deleted 24 h after `done`.
- **Badge.** It shows:
  - the count of open red/yellow reviews (red or yellow background);
  - a gray number for pending uploads;
  - `OFF` when disarmed;
  - `!` when the service has been unreachable for more than 2 min.

  It is updated by the 1-min alarm polling `/captures?review=open` and `/health`.

## 3. Analysis, fusion and confidence

### 3.1 Segmentation (service, decision: whole buffer uploaded)

Cut points:
- `timeline` track changes;
- silence gaps of 1.5 s or more (frame RMS below −50 dBFS), which catch pauses;
- the buffer edges.

The **analysis segment** is the contiguous piece that contains `[in, out]`, capped at the last 120 s before `out`.

If `[in, out]` spans a cut, the segment is the piece holding the larger share, and the reason `REGION_SPANS_TRACKS` caps the level at yellow.

Seeks within the same video are not cut in v1. A seek shows up as `drift`/`ibi_cv`, which pushes the level to yellow or red. Seek events from a YouTube-frame content script are a follow-up.

### 3.2 Signals

| Signal | Definition |
|---|---|
| `active_s` | Segment seconds with 50 ms RMS above −50 dBFS |
| `bt_bpm_ls` | `60 / slope` of the least-squares fit of Beat This `final0` beat times against beat index (decision). Null if there are fewer than 16 beats |
| `es_bpm_ls` | The same fit applied to Essentia `RhythmExtractor2013(multifeature)` ticks. `es_conf` is its confidence, 0–5.32 |
| `ibi_cv` | `1.4826 · MAD(diff(beats)) / median(diff(beats))` |
| `drift` | CV of the least-squares BPM over consecutive 8-beat windows |
| `skey_probs` | S-KEY run on 20 s windows with a 10 s hop (decision). `p` = mean of the window probabilities; `skey_margin = p1 − p2`; `skey_vote` = share of windows whose argmax is top-1 |
| `edma` | Essentia `KeyExtractor(profileType="edma")`: key and strength |
| `downbeat` | Spacing in beats between consecutive Beat This downbeats. `spacing_mode` and `spacing_share` |
| `health` | `dropped_quanta`, `REGION_SPANS_TRACKS` |

### 3.3 Fusion (charter rule plus the decision-log refinements)

```
BPM: A = bt_bpm_ls (fallback es_bpm_ls), M = samplette_tempo
     if M and rel(A,M) ∈ {same, octave}: value = M, candidates = [M, A] if octave else [M]
     else: value = A, candidates = [A] + [M] if M + [es_bpm_ls] if rel(A,es) ≠ same
Key: A = skey top-1 (fallback edma), M = samplette_key
     if M and keyrel(A,M) ∈ {same, relative}: value = M, candidates = [M, A] if relative else [M]
     else: value = A, candidates = [A, edma or skey top-2, M]
Warp: tempo = value; anchor = downbeat if downbeat.level = green else first beat
```

The octave-with-metadata case takes the metadata value, caps at yellow and shows both values (decision). The warp follows the **displayed value**, so the name and the audible grid always agree. When the metadata octave is wrong, the user sees "174 BPM (87?)" and the device's ×2/÷2 button fixes it.

### 3.4 Levels: green conjunction, explicit red, else yellow

**BPM is green only if all of these hold:**

- `B-G1` `active_s ≥ 30`
- `B-G2` `n_beats ≥ 16`
- `B-G3` `rel(bt_bpm_ls, es_bpm_ls) = same` (≤ 2 %). Octave or triplet relations fail this, **whatever the metadata says**.
- `B-G4` `es_conf ≥ 1.5`
- `B-G5` `drift ≤ 0.02` and `ibi_cv ≤ 0.04`
- `B-G6` metadata is absent, or `rel(value, M) = same`
- `B-G7` `downbeat.level = green`
- `B-G8` `dropped_quanta = 0`, and no `REGION_SPANS_TRACKS`

**Key is green only if all of these hold:**

- `K-G1` `active_s ≥ 30`
- `K-G2` `keyrel(skey_top1, edma) = same`. Relative, parallel, fifth or different fail this, **whatever the metadata says or the margin is**.
- `K-G3` `skey_margin ≥ 0.08`
- `K-G4` `skey_vote ≥ 0.6`
- `K-G5` metadata is absent, or `keyrel(value, M) = same`
- `K-G6` the same health checks as `B-G8`

**Downbeat is green only if** `spacing_mode ∈ {3, 4}` and `spacing_share ≥ 0.8`. Otherwise it is yellow (`DOWNBEAT_UNRELIABLE`), and the BPM level is capped at yellow (decision).

**Red if any of these hold:**

| Dimension | Red conditions |
|---|---|
| BPM | `NO_BEATS` (fewer than 16 beats from both estimators); `active_s < 10`; `rel(bt, es) ∈ {triplet, different}` and M is not `same` as either estimator; `drift > 0.05` or `ibi_cv > 0.08` (the warp plan switches to one marker per beat) |
| Key | `KEY_FAILED`; `active_s < 10`; `keyrel(skey_top1, edma) = different` and M equals neither; `skey_margin < 0.03` and edma strength `< 0.5` |
| System | `ANALYSIS_FAILED` (3 attempts); `SILENT_INPUT`; `INSERT_FAILED` / `WARP_FAILED` (reported by the device) |

**Otherwise the level is yellow.** Every failed green condition contributes its reason code (`AUDIO_SHORT`, `EST_OCTAVE_ONLY`, `EST_RELATIVE_ONLY`, `LOW_MARGIN`, `LOW_VOTE`, `LOW_BEAT_CONF`, `TEMPO_DRIFT`, `META_DISAGREE`, `DOWNBEAT_UNRELIABLE`, `CAPTURE_DROPOUTS`, `REGION_SPANS_TRACKS`, …). The capture level is the worst of BPM, key and system. A failed analysis still inserts a red clip named `?? BPM · ?? key !`.

**Mandatory property tests** (F5 acceptance). Generated over the signal space; each asserts the result is never green when:

- (a) any pair of BPM sources is octave-related;
- (b) skey vs edma is `relative`, `parallel` or `fifth`;
- (c) `active_s < 30`;
- (d) removing the metadata would leave the result non-green (metadata never raises the level);
- (e) the downbeat is not green;
- (f) dropouts are present.

Concrete regression cases from the critiques:

| Beat This | Essentia | Samplette | S-KEY (margin) | edma | Expected |
|---|---|---|---|---|---|
| 85 | 170 | 85 | — | — | BPM yellow, value 85, candidates [85, 170] |
| — | — | — | F major (0.12) | D minor | Key yellow (`EST_RELATIVE_ONLY`) |
| 87 | 174 | 174 | — | — | value 174, yellow, display `174 BPM (87?)` |

**Calibrating (user decision).** Until the golden gate passes on user labels, `calibration = "calibrating"`:

- Greens are shown green, with a "calibrating" badge in the device panel and the popup.
- **1 in 5 greens is audited.** The rule is deterministic: `int(capture_id[-4:], 16) % 5 == 0`. An audited capture gets `audit: true`, and the device asks "Confirm / Fix" (×2, ÷2, pick a candidate, type a key) through `POST /review` with `source: "green_audit"`.
- Audit results feed the golden candidates, and the wrong-green rate observed in audits is reported in `/v1/status`.

The `calibration` value flips to `verified` only through a config change that the golden gate pipeline writes.

**Initial thresholds** live in `thresholds.toml` and are versioned in every result: 2 %, 1.5, 0.02 / 0.05, 0.04 / 0.08, 0.08 / 0.03, 0.6, 0.8. They are placeholders until calibration. S-KEY is diffuse on real music: a correct real track gave 0.27 vs 0.18.

### 3.5 Golden gate (R1, R8)

The gate runs on ubuntu from committed `snapshots/*.json` (raw signals) plus `labels.csv`. No audio goes in git or on runners.

**Wrong** follows the charter definitions:
- BPM: more than 2 % off, including octave errors.
- Key: not exactly equal (relative counts as wrong).

**Gates:**

1. Silent-error rate ≤ 5 % with at least 30 green clips (charter). The Clopper–Pearson 95 % upper bound is reported, not gated.
2. Per-clip regression against `baseline.json`: fail if any clip becomes wrong-and-green.
3. Green fraction ≥ 0.3.
4. Every snapshot's `analyzer_version` must equal the pinned estimator versions.
5. Before user labels exist: synthetic fixtures with 0 wrong-but-green, and the report says "tested, not verified".

Snapshots are regenerated locally with `crate-capture golden snapshot`, which needs the audio. Labels can be added by the user with `crate-capture golden label` (loop playback, tap tempo, pick a key), which ships in **wave 2**, and from review and audit verdicts.

**Discogs labels (the user asked about this).** Samplette's Discogs/AcousticBrainz values can be a **secondary, non-gating** set. They can measure gross disagreement and enlarge the regression baseline. They **cannot be the gate's labels**, for two reasons:

- AcousticBrainz values are themselves Essentia estimates, and Discogs tempos are often missing or rough. Gating on them would measure agreement with a correlated algorithm, not correctness (skeptic A3).
- The decision log says metadata never raises confidence, so it can't define truth either.

The cheap path to real labels: about 30 green audits plus the review verdicts from normal use (Open Q2).

## 4. Feature breakdown (v1, 20 features)

| # | Feature | Deps | Acceptance (testable) |
|---|---|---|---|
| **F0** | Skeleton + base CI: layout, pyproject with verified pins + CPU torch index on Linux, WXT init, device `node:test`, path-filtered `ci.yml` | — | CI green on a PR; `uv sync --frozen` works on macOS arm64 and ubuntu; `wxt build` works |
| **F1** | Contracts: schemas + valid/invalid examples; hand-written pydantic + TS types | F0 | Both suites validate all valid examples and reject all invalid ones; a schema change without an updated example fails CI |
| **F2** | Service core + ingest: config, SQLite WAL + `user_version` migrations (DB `.backup` before any migration), library writer, `POST/GET /captures`, health/ready/status, JSON logs, Origin check | F1 | Duplicate POST → 200 duplicate; `kill -9` mid-upload → no row, tmp swept at start; disk low → 507; library unwritable → `/ready` 503; foreign Origin → 403 |
| **F3** | Event log + long-poll + ack + server cursor + latest-instance inserter + stale flag | F2 | 5 events while disconnected → replayed in order; `after=0` from a fresh device after acks → nothing replayed; ack from an old instance → 409; long-poll returns < 100 ms after insert |
| **F4** | Estimators: own I/O (soundfile/soxr, ffmpeg fallback), Beat This (local checkpoint), least-squares BPM, Essentia ticks + key, vendored windowed S-KEY + vote, downbeat spacing, model manifest + fetch | F0 | Synthetic 70/85/92/140/171.43/174 BPM within 0.1 % (LS); peak RSS < 2.5 GB on a 180 s segment; warm total < 10 s; analysis works with the network blocked |
| **F5** | Scoring (pure): agree, fuse, levels, downbeat, naming, warp math, thresholds | F1 | A table case per reason code and per fusion branch; the §3.4 property tests (a)–(f); the three critique cases; warp beat `4N` lands within 1 ms |
| **F6** | Pipeline: one worker subprocess (spawn, `nice 10`, 2 torch threads, 120 s timeout), attempts incremented before run (3 → failed + red insert), segmentation, region cut, events, sync `/analyze` at the front of the queue, calibrating + audit flags | F2, F3, F4, F5 | Kill the worker mid-job → one result; a poison file → red after 3 attempts and the service stays up; two-track buffer → segment excludes the old track; ingest → event p95 < 10 s for 180 s; no audible dropouts in Live during 3 analyses (manual, recorded) |
| **F7** | Alerts: osascript notification (spike: does it show from launchd; else terminal-notifier), coalescing to ≤ 1 per 10 s, errors stored on the capture | F6 | Yellow/red → one notification; green → none; notifier failure is logged and recorded, and the pipeline is unaffected |
| **F8** | Golden harness: snapshot, evaluate, report, label CLI, `golden.yml` gates 1–5 | F4, F5 | Gate fails on an injected wrong-green, on all-red, and on a version mismatch; passes the baseline; the report lists each silent error with its signals |
| **F9** | Sync-folder copy (R6): tmp + rename + sha verify, retry every 5 min, folder missing = offline | F2 | 20 captures with the folder absent → none copied, pipeline unaffected; folder appears → all copied, checksums match |
| **F10** | Install/ops: `install.sh` (git archive → `releases/<ver>`, `uv sync --frozen`, fetch models, `current` symlink, plist, `launchctl bootstrap`, wait for `/ready`, copy `.amxd`), `upgrade.sh`, `rollback.sh` (manual), `uninstall.sh` (keeps the library), `doctor` (5 checks: launchd loaded, `/ready`, models sha, disk, oldest pending/unacked age) | F2 | Fresh-HOME install works; upgrade then rollback leaves the DB intact; `kill -9` → back within 10 s; `plutil -lint` passes |
| **F11** | Extension capture core: manifest (key, permissions), arm, offscreen `USER_MEDIA`, passthrough, 180 s worklet ring, dropout counter, timeline stamping | F0 | Playwright `--allowlisted-extension-id`: 440 Hz tone captured, peak within 1 Hz; tab audible while armed; tab close → `OFF` badge + notification |
| **F12** | Mark + WAV + outbox + upload: Alt+Shift+S toggle, PCM24 encode, IndexedDB outbox, offscreen first attempt, SW alarm retries, dead-letter + Download | F11, F1 | WAV region = in/out ± 50 ms; service down 10 min → all captures arrive in order once; Chrome restart with pending captures → they arrive; 400 → dead letter, WAV downloadable |
| **F13** | Samplette scraper + track-change events | F1 | 5 saved pages → exact meta; missing dialog → nulls + warning; youtube-id change → timeline event |
| **F14** | Extension status UX: badge, popup (outbox, dead letters, reviews, calibrating badge, Copy diagnostics) | F12, F3 | Badge state machine unit tests; diagnostics include the last 500 log lines + versions |
| **F15** | **M1 actuator spike** (start first): op list, read-backs, `file_path` scan, warp-marker clearing, anchor inside the exact region (negative beats) with fallbacks, v8 vs js, self-test button | — | In Live 12.4.16: insert verified by readback; click WAV stays in sync over 8 bars at project tempo 80 and 120; a second insert of the same path → duplicate; findings in `docs/live-api-notes.md` |
| **F16** | Device brain: long-poll, ack, backoff, Node restart handling, Inbox (+ "Insert all"), not-inserter state | F1, F15; F3 can be mocked | `node:test`: replay order, duplicate → one track (FakeLom), stale → inbox, 409 → observer UI; manual: kill Node → pending events delivered once |
| **F17** | Device UI: needs-review list, audit prompt (Confirm/Fix, ×2/÷2), analyze selected clip (`detail_clip`), `live.drop`, Apply, calibrating badge; freeze checklist | F16, F6 | Select a clip → result within 60 s for a 4-min file; Apply renames, colors and warps; an audit verdict appears in `labels`; the frozen device works in a fresh set |
| **F18** | CI/CD: `golden.yml`, `nightly-macos.yml` (macos-15: real wheel install into a temp HOME + estimator smoke), `release.yml` (tag → extension zip, `.amxd`, model mirror asset, checksums), branch protection | F0, F8 | A red check blocks the PR; a tag produces a release with all assets; the nightly run is green |
| **F19** | E2E + chaos (3 scenarios: kill service mid-analysis, kill device before ack, service down at upload), Python fake extension and fake device | F6, F3, F12 (fakes ok) | Every capture ends in exactly one terminal state (I1); zero duplicate inserts (I3) |

### Waves (3–5 in parallel)

| Wave | Features |
|---|---|
| W0 | F0 |
| W1 | **F15**, F1, F4, F5, F11 |
| W2 | F2, F3, F12, F13, **F8** (the label CLI ships early so the calibrating period is short) |
| W3 | F6, F16, F10, F14, F9 |
| W4 | F7, F17, F18, F19 |

## 5. Delivery and rollout

### 5.1 Ship order

1. **M1** (F15 + F16 with `send_event.py`): a hard-coded WAV lands verified in Live.
2. **M2** (F11–F14 against a stub service): captures persist through outages.
3. **M3** (F2–F8, F17): the full loop. Greens are shown with the "calibrating" badge and 1 in 5 is audited.
4. **M4** (F9): sync folder.
5. **Verified**: when the golden gate passes on at least 30 user-confirmed greens, `calibration` flips to `verified` and audits drop to an optional rate.

### 5.2 Install

`install.sh` works from a release tag, never from the working tree. Agents' worktrees and branches can't alter the running service.

- `git archive` the release into `releases/<ver>`, then `uv sync --frozen`.
- Fetch the models (mirrored release asset, sha256-checked).
- Point `current` at the release.
- Render the plist with absolute paths. Settings: `ProgramArguments = [current/.venv/bin/crate-capture, serve]`, `KeepAlive = {SuccessfulExit: false}`, `RunAtLoad`, `ThrottleInterval = 10`, `Nice = 5`, logs to `~/Library/Logs/crate-capture/`.
- Bootstrap with `launchctl bootstrap gui/$UID` and wait for `/v1/ready`.
- Build the extension into a stable path `…/crate-capture/extension/current`. The user loads it unpacked **once**; the manifest `key` keeps the ID stable across upgrades.
- Copy the `.amxd` into the User Library and keep the previous one as `.prev`.

### 5.3 Upgrade and rollback

- `upgrade.sh <tag>` installs next to the current release, runs `sqlite3 .backup`, flips the symlink and runs `launchctl kickstart -k`. It prints a `/ready` result.
- `rollback.sh` flips back to the previous release.
- Migrations are additive only, so older code still runs on a newer DB. The DB backup exists for the non-additive exception.
- Extension: copy the previous build back and click reload. Device: restore `.prev`.
- `/v1` contracts are additive within v1: readers ignore unknown response fields, and the service accepts requests from schema vN and vN−1.
- Data is never touched by upgrade, rollback or uninstall.

### 5.4 Observability

- `service.jsonl` has one line per state transition: `ts, level, event, capture_id, state_from, state_to, duration_ms, error_code`.
- `/v1/status` and `doctor` cover the ops view.
- The extension's "Copy diagnostics" and the device's `device.jsonl` cover the other two parts.

## 6. Risks

| Risk | Containment |
|---|---|
| Live API quirks (dict args, deferred `warping`, Auto-Warp markers, negative beats) | F15 first; read-backs; marker clearing; fallbacks; a failed warp is still inserted as a red clip |
| Silent errors from correlated estimators, or a small n | Green conjunction + property tests; per-clip regression; calibrating badge + 1-in-5 audits measure wrong-greens in normal use |
| Alarm fatigue | Green floor in the gate; thresholds calibrated against real margins; coalesced notifications |
| Ring buffer mixes songs | Track-change + silence segmentation; `REGION_SPANS_TRACKS`; drift catches seeks |
| Memory/CPU next to Live | Windowed S-KEY (~1.8 GB); one subprocess at nice 10 with 2 threads; dropout check recorded in F6 |
| Poison input crash loop | Attempts incremented before run; subprocess isolation |
| Duplicates / floods | Server cursor, latest-instance inserter, `file_path` scan, stale → Inbox |
| Dependency rot (py3.12 / essentia dev1389 / torch 2.7) | Lock file; vendored S-KEY; nightly macOS install; Essentia isolated in 2 modules (AGPL boundary) |
| Model host outage | Mirrored release asset + sha; no runtime download |
| Licenses | Essentia is AGPL-3.0; S-KEY weights are non-commercial research only; Beat This is MIT. Fine for personal use; revisit before any distribution or v2 cloud |

## 7. Verification log

Verified this session (details in round 1 and `spike-deps.md`):

- PyPI `skey` is an unrelated package. S-KEY probabilities are reachable through its internals.
- Essentia cp312 wheels for arm64 exist only for `dev1389`.
- The stack resolves for macOS and Linux (Linux needs the CPU torch index to avoid CUDA wheels).
- Beat This loads a local checkpoint file.
- Max 9.1.5 ships Node 22.18 with global `WebSocket` and `fetch`, and has `v8` (ES6+) and `js` (ES5).
- `tabCapture`: needs invocation, the stream id is single-use, capture mutes the tab, and `--allowlisted-extension-id` works for tests.
- Offscreen documents have no lifetime limit except `AUDIO_PLAYBACK`.
- LOM: `create_audio_clip`, `add_warp_marker {beat_time, sample_time}`, `remove_warp_marker(beat_time)`, deferred `warping`. There is no `clear_warp_markers`.

Unverified, with the feature that settles it:

| Item | Feature |
|---|---|
| LiveAPI inside `v8` | F15 |
| `sample_time` unit and negative-beat anchors | F15 |
| Effect of Auto-Warp Long Samples on `create_audio_clip` | F15 |
| WXT offscreen entrypoint path | F11 |
| Capture survives Samplette's SPA navigation | F11 |
| `osascript` notifications from a LaunchAgent | F7 |
| Top-frame youtube-id change timing vs actual audio switch | F13 |

## 8. v1 minimal durability set, and what's deferred

**In v1:**

- Service: `/health` + `/ready` + `/status`; persist before ack; idempotent POST by `capture_id`; WAV header validation.
- Delivery: event log + server cursor + latest-instance inserter + `file_path` dedupe; stale → Inbox.
- Analysis: one worker subprocess with attempts-before-run; failure → red clip.
- Extension: IndexedDB outbox with SW retries and dead-letter download.
- Ops: release dir + symlink; manual `rollback.sh` + DB backup before migration; 5-check `doctor`; 3 chaos scenarios.

**Deferred to `followups.md`:**

- WebCrypto sha256 + `409 ID_CONFLICT`
- `X-Request-Id`
- `reindex`, `replay`
- Auto-rollback on a failed `/ready`
- Schema codegen
- YouTube-frame seek/pause events
- ntfy
- Extra `doctor` checks
- An async `/analyze` with a result channel
- A WS transport

## 9. Changed after critique

### Changed (accepted)

| What | Why / source |
|---|---|
| **Rule table rewritten as a green conjunction + explicit red + else yellow.** It fixes both R1 holes the critiques found: 85/170/85 is no longer green (`B-G3` needs the estimators to be `same`), and F major vs D minor at margin 0.12 is no longer green (`K-G2` needs `same`). Property tests (a)–(f) and the critique cases are F5 acceptance criteria | Skeptic and pragmatist |
| Octave with metadata → metadata value, capped at yellow, both shown. Warp tempo = displayed value, so the name and the grid agree | Decision log; skeptic's label/grid point |
| BPM by least-squares fit for both estimators; Essentia from ticks | Skeptic E5 + decision (median bias up to 2.9 %) |
| S-KEY in 20 s windows + vote share; RSS budget in F4 | Skeptic E3 + decision |
| Whole buffer uploaded; track-change + silence segmentation in the service; `REGION_SPANS_TRACKS` | Skeptic A1, pragmatist, decision |
| Downbeat check by spacing mode/share; downbeat doubt caps at yellow | Skeptic + decision |
| WebSocket replaced by long-poll with a server-owned cursor; ping/pong and observer handover replaced by "latest instance wins" + 409 | Decision log; skeptic "latest hello wins" |
| `clip.wav` = the exact user region; downbeat trimming only as a fallback | Skeptic: trimming destroys user audio exactly when the downbeat is unreliable |
| Gate aligned to the charter (≤ 5 % with ≥ 30 greens) + per-clip regression + Clopper–Pearson reported + green floor 0.3 | Charter, skeptic |
| Calibrating badge + deterministic 1-in-5 green audit; label CLI moved to wave 2 | User decision, pragmatist |
| 180 s buffer, Alt+Shift+S toggle | Decision log |
| Vendored S-KEY; torch 2.7.x pinned; weights licence noted | Skeptic; consensus |
| Origin check replaces the custom-header preflight trick | Pragmatist |
| Sync `/analyze`, front of the queue | Pragmatist (one code path) |
| Cut to the minimal durability set; deferred items listed in §8; features 22 → 20; chaos 7 → 3 scenarios; doctor down to 5 checks; codegen dropped | Skeptic + pragmatist "overbuilt" |
| Clearing Auto-Warp markers emulated with `remove_warp_marker` (no `clear_warp_markers` in the LOM) | My own critique of the pragmatist, applied here |

### Rejected

| What | Why |
|---|---|
| **Pragmatist: install from the repo working tree, rollback with `git checkout`** | Agent worktrees and `uv sync` in the repo would swap the venv under the running service. Release dirs cost about 10 lines of `install.sh`. Kept, without auto-rollback |
| **Pragmatist: drop the inserter role entirely, rely on `file_path` dedupe** | Dedupe only sees the current set. Two sets/devices polling one log would split events between sets. The decision log also keeps the single inserter. Kept in its cheapest form (latest instance wins, 409) |
| **Skeptic: stale → Inbox default off** | The Inbox is in the decision log. "Insert all" makes the batch workflow one click. The default threshold goes to the user as a UX call (Open Q1) |
| **Skeptic: subprocess pool cut to zero / in-thread** | Not proposed by the skeptic (they kept one subprocess), but the pragmatist's thread model was the crash-loop blocker. One subprocess is the agreed middle |
| **Using Discogs/Samplette metadata as gate labels** (user's question) | It is correlated with the estimators, and the decision says metadata never raises confidence. Allowed as a secondary, non-gating report set |

## 10. Open questions for the leader

1. **Stale → Inbox threshold** (UX, ask the user): 15 min, 2 h, or "only events created while Live was closed"?
2. **Golden labels:** reply to the user that Discogs values can't be the truth set (§3.5). The fastest real path is the audit prompts plus a 1-hour label session with the CLI when convenient.
3. **`clip.wav` anchor:** confirm "exact region with beat 0 at the downbeat" as the default, pending F15's negative-beat finding.
4. **Frozen `.amxd`:** plain binary commit in `device/` per release plus a release asset (recommended), or a release asset only.
