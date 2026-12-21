# crate-capture: implementation spec (authoritative)

Status: synthesis v1, 2026-12-20. Written by the synthesizer for the leader.
Sources:
- Base: `draft-pragmatist.md` (skeleton, contracts/, op-executor device).
- Merged in: robustness invariants (exactly one final state, subprocess analysis with attempts, release-folder rollback) and skeptic analysis rules (strict green conjunction, explicit red list, else yellow, name BPM == warp BPM).
- Binding: the charter decision log.

Where the drafts disagree, §0 says what I chose. Anything not verified is marked **[U]**, with the feature that settles it.

---

## 0. Conflicts resolved in this synthesis

| # | Topic | Drafts | Chosen | Why |
|---|---|---|---|---|
| C1 | Clip file | P/R: `clip.wav` trimmed to the downbeat. S: exact region | **Exact user region.** Beat 0 is placed at the first downbeat by a warp marker. An aligned file is a static fallback (`clip_mode=aligned`) only if S2 shows anchors with audio before beat 0 fail | Decision log |
| C2 | Warp period vs name | P: grid from measured beats × octave. S: period = 60/value | **Markers come from the measured beats × octave factor `m`. The clip name shows that warp tempo.** The fused `bpm.value` (charter rule) is stored, shown in the panel and scored by the gate | Satisfies "name BPM == warp BPM" and stays audibly right. A 60/M period drifts up to 2% (about 0.2 s over 8 bars) when the metadata is slightly off |
| C3 | `/analyze` | P: async plus a targeted event. R/S: sync | **Sync**, priority slot, 60 s timeout | One code path. Async is a follow-up if F14 measures blocking |
| C4 | Region crosses a track change | P: red. R: yellow | **Red** (`REGION_SPANS_TRACKS`) | R1 comes first: the clip holds two records |
| C5 | Key red rule | P: margin < 0.03, or fifth/parallel/other. R: margin < 0.03 ∧ edma strength < 0.5 | **Skeptic:** margin < 0.03, or `other` with no metadata match | Decision: skeptic rules |
| C6 | Stale → Inbox | P: 900 s. R: UX question. S: off | **Older than 2 h, or created while no inserter was seen** (both configurable) | Decision log |
| C7 | WAV format | P: f32. R/S: s24 | **PCM s24le** at the native rate | S3 spike encoder; charter says "PCM" |
| C8 | torch | Drafts: pin 2.7.x | **uv `override-dependencies` + lock** (resolves torch 2.16, verified in spike-deps), CPU index on Linux | Leader instruction; S-KEY is vendored anyway |
| C9 | Port | 47390 vs 47823 | **47823** | 2 of 3 drafts |
| C10 | Extension sha256 + 409 | R deferred it | **In** (WebCrypto, about 0.1 s for 52 MB) | Cheap; idempotency needs it |
| C11 | `doctor` | P: deferred. R: 5 checks | **5 checks** | Leader asked for doctor |
| C12 | Upgrade auto-revert | P: yes. R/S: manual | **Yes**: about 5 lines in `upgrade.sh` (revert if `/ready` fails within 60 s). `rollback.sh` also exists | Cheap safety |
| C13 | Lease | P: role + 60 s silence. R: latest wins + 409 | **Both**: latest `role=inserter` poller takes the lease; a holder silent for 60 s loses it; an ack from a non-holder gets 409 | Union; same code |
| C14 | Inbox storage | R: device file | **Server-side state `inboxed`**, listed via `GET /v1/captures?state=inboxed` | A device file would be a second source of truth |
| C15 | Downbeat | R: a BPM green condition. S: its own dimension | **Own dimension.** It caps the clip at yellow and adds `?` to the BPM part of the name | Decision log; one rule, one place |
| C16 | Segment window | R: last 120 s before out. P/S: centred | **Centred on the region, clamped to the run** | Uses audio on both sides |
| C17 | Labeling | R/S: CLI. P: page | **Page `/label` served by the service**, plus `crate-golden export` | Metronome and drone need audio playback |

---

## 1. Summary and architecture

- One hotkey on samplette.io saves the whole 180 s ring buffer plus the marked region to an IndexedDB outbox, then uploads it to a local service.
- The service persists the capture before it acks. It segments the buffer, analyzes it in a subprocess, scores it, and appends a `capture.insert` event.
- The M4L device long-polls, runs a whitelisted op list in Live, reads the result back, and acks.
- Every result carries green, yellow or red. Non-green raises four alerts. Green is rules-based and shows a "calibrating" badge until the golden gate passes on user labels. One green in five is audited.

```mermaid
flowchart LR
  subgraph Chrome["Chrome (unpacked MV3, WXT)"]
    CS["samplette.content.ts<br/>metadata + track events"] -->|runtime msg| OFF["offscreen doc (USER_MEDIA)<br/>passthrough, 180 s ring worklet,<br/>mark, WAV s24, sha256"]
    OFF --> IDB[("IndexedDB outbox")]
    SW["background SW<br/>arm, hotkeys, alarms retry,<br/>badge"] --> IDB
  end
  IDB -->|POST /v1/captures| API
  subgraph SVC["Service (launchd, 127.0.0.1:47823)"]
    API["FastAPI /v1"] --> DB[("SQLite WAL<br/>captures, events, cursors, reviews")]
    API --> LIB[("Library, write-once<br/>~/Music/crate-capture/library")]
    SUP["worker supervisor"] --> CH["analysis subprocess (nice 10)<br/>Beat This, Essentia, S-KEY"]
    CH --> SC["pure scorer<br/>fusion, levels, warp, names"]
    SC --> DB
    AL["alerts (osascript)"]
    SY["sync copier"] --> SF[("sync folder")]
  end
  subgraph LIVE["Ableton Live 12.4.16"]
    NODE["node/main.mjs (Node 22)<br/>long-poll, lease, ack, UI model"] --> LOM["live/lom.js<br/>op executor + readback"]
    LOM --> SET[("Live set")]
  end
  NODE -->|GET /v1/events, POST ack, /analyze, /reviews| API
  LP["/label page"] --> API
```

| Component | Owns | Never does |
|---|---|---|
| Extension | Arming, ring buffer, marks, WAV, durable outbox, scrape, badge | Analysis; deleting an outbox record before a 2xx |
| Service | Persist-before-ack, segmentation, analysis, fusion, levels, warp math, names, event log, cursor, lease, alerts, sync, labels, gate tooling | Running from a dev tree; writing inside iCloud; network access at analysis time |
| Device | Executing ops, readback, ack, Needs review / Inbox / audit UI, analyze-in-Live, Apply | Deleting tracks or clips; saving the set; deciding values or levels |

---

## 2. Repo layout and toolchain

```
crate-capture/
├── Makefile                 # install, dev, test, golden, smoke, m1, fixtures
├── .python-version          # 3.12
├── contracts/
│   ├── schemas/{capture-meta,capture,result,signals,event,ack,analyze-request,review,error}.v1.json
│   └── examples/{valid,invalid}/<schema>.*.json
├── extension/               # WXT ^0.21.5, TypeScript, MV3, Node 24 locally and in CI
│   ├── wxt.config.ts        # manifest key → id kgbhjcpfldnmldjocipmbjbfhdpebhef (from S3)
│   ├── entrypoints/{background.ts, offscreen/{index.html,main.ts}, samplette.content.ts, popup/}
│   ├── public/ring-worklet.js
│   ├── lib/{ring,wav,mark,meta,outbox,uploader,api,badge,scrape,selectors,uuidv7,log}.ts
│   └── tests/{unit,e2e,fixtures/pages}
├── service/                 # Python 3.12, uv
│   ├── pyproject.toml  uv.lock
│   ├── vendor/skey/         # Deezer S-KEY inference files + skey.pt @ 80d9590, LICENSE + weights NOTICE
│   ├── models/manifest.toml # beat_this final0: url, mirror url (release asset), sha256
│   ├── src/crate_capture/
│   │   ├── app.py config.py cli.py logging.py contracts.py library.py events.py
│   │   ├── api/{captures,events,health,analyze,reviews,label}.py   # app.py auto-includes every api/* router
│   │   ├── store/{db.py, migrations/NNN_*.sql}
│   │   ├── audio/{io.py, segment.py, cut.py}
│   │   ├── estimators/{beat_this.py, essentia_rhythm.py, essentia_key.py, skey.py, signals.py, fetch.py}
│   │   ├── scoring/{agree.py, fuse.py, rules.py, naming.py, warp.py, audit.py}   # pure
│   │   ├── thresholds.toml
│   │   ├── worker/{supervisor.py, child.py}   pipeline.py  pipeline_stub.py
│   │   ├── alerts.py  sync.py  reviews.py  doctor.py
│   │   ├── web/label.html
│   │   └── golden/{cli.py, snapshot.py, eval.py, report.py, export.py}
│   ├── golden/{labels.csv, silver.csv, snapshots.jsonl, baseline.json, synthetic/make.py}
│   └── tests/{unit, contract, integration, chaos, e2e}
├── device/                  # Max 9.1.5 in Live 12.4.16, Node for Max 22.18
│   ├── CrateCapture.amxd    # dev: unfrozen, loads src/; release: frozen copy committed per tag
│   ├── src/node/{main.mjs, plan.mjs, client.mjs, ui.mjs}
│   ├── src/live/{lom.js, observe.js}
│   ├── test/{lom,node,ui}/*.test.mjs   # node:test, FakeLom
│   ├── fixtures/make_fixtures.py       # click WAVs (generated, git-ignored)
│   ├── tools/m1_insert.py              # M1 driver (from S2 s2.py)
│   └── SELFTEST.md
├── scripts/{install,upgrade,rollback,uninstall,build_release,smoke}.sh
├── scripts/launchd/com.cratecapture.service.plist.tmpl
├── tools/{fake_extension.py, fake_device.py}
├── docs/{setup,contract,confidence,operations,testing,live-api-notes,capture-notes,calibration-report}.md
└── .github/workflows/{ci,golden,nightly-macos,release}.yml
```

**Toolchain pins**

| Part | Pin |
|---|---|
| Python | 3.12 (`requires-python = ">=3.12,<3.13"`), managed by uv 0.14. Never the system 3.9 |
| Essentia | `essentia==2.1b6.dev1389` (only cp312 arm64 and manylinux wheel) |
| Beat This | `beat-this==1.1.0`, checkpoint `final0`, sha-pinned in `models/manifest.toml`, mirrored as a release asset |
| S-KEY | vendored at commit `80d9590e150b836a341dfc6dbf05aa20bc81d10b`, and the four inference files plus `skey.pt`. Whether `hcqt.py` needs `nnAudio` is **[U] F0** |
| torch | `torch>=2.7`, `torchaudio>=2.7` via overrides; exact versions come from `uv.lock` (2.16.0 / 2.11.1 resolved in spike-deps). Linux uses the PyTorch CPU index. That the CPU index has cp312 wheels for the locked version is **[U] F0/F1** |
| Other Python | fastapi 0.168.*, uvicorn 0.58.*, pydantic 2, numpy ≥ 2.2, soundfile ≥ 0.13.1, soxr, mir_eval 0.8.*, jsonschema; ruff and pytest (dev) |
| Extension | WXT ^0.21.5, TypeScript ^7, vitest ^5, Playwright ^1.66 (from S3), fake-indexeddb, ajv (dev) |
| Device | Node for Max 22.18 (global `fetch`); zero npm deps; CI on Node 22 |

```toml
# service/pyproject.toml (excerpt)
[tool.uv]
override-dependencies = ["numpy>=2.2", "torch>=2.7", "torchaudio>=2.7", "soundfile>=0.13.1"]
[tool.uv.sources]
torch      = [{ index = "pytorch-cpu", marker = "sys_platform == 'linux'" }]
torchaudio = [{ index = "pytorch-cpu", marker = "sys_platform == 'linux'" }]
[[tool.uv.index]]
name = "pytorch-cpu"
url = "https://download.pytorch.org/whl/cpu"
explicit = true
[project.scripts]
crate-capture = "crate_capture.cli:main"        # serve | doctor | reindex | fetch-models
crate-golden  = "crate_capture.golden.cli:main" # snapshot | eval | report | accept | export | calibrate
```

**Runtime paths**

| What | Where |
|---|---|
| Service | `127.0.0.1:47823`, prefix `/v1` |
| State | `~/Library/Application Support/crate-capture/`: `config.toml`, `state.sqlite`, `models/`, `releases/<tag>/`, `current` symlink, `backups/`, `extension/{current,prev}` |
| Library | `~/Music/crate-capture/library/YYYY/MM/<capture_id>/`: `buffer.wav`, `clip.wav` (exact region), `clip_aligned.wav` (only in `clip_mode=aligned`), `meta.json`, `analysis-<n>.json`. `install.sh` refuses any path under `~/Music/library` |
| Logs | `~/Library/Logs/crate-capture/`: `service.jsonl` (10 MB × 5, `capture_id` on every line), `launchd.{out,err}`, `device.jsonl` |

**Agent safety.** Tests and agents run `install.sh` only with a temporary `HOME`. Agent edits under `~/Music/Ableton/**` and `~/Library/Preferences/Ableton/**` are denied by policy. Only the user's own install run copies the `.amxd` into the User Library.

---

## 3. Contracts

JSON Schemas live in `contracts/schemas/*.v1.json`. Valid and invalid examples are loaded by pytest, vitest and node:test. Types are hand-written (no codegen). The service accepts schema vN and vN−1. Readers ignore unknown fields.

### 3.1 HTTP API (`/v1`)

Common rules:
- Any request whose `Origin` header is present and isn't `chrome-extension://kgbhjcpfldnmldjocipmbjbfhdpebhef` gets `403 forbidden_origin`.
- Errors use `error.v1`: `{"error":{"code":"snake_case","message":"…","retryable":bool}}`.

| Endpoint | Request | Success | Errors |
|---|---|---|---|
| `GET /health` | — | 200 `{ok, version, calibrating}` | — |
| `GET /ready` | — | 200 `{ok:true, checks:{db,library,disk,models,worker}}` | 503 with the failing check named |
| `GET /status` | — | 200: counts per state, oldest non-final age, inserter `{instance, last_seen_s}`, unacked events, sync backlog, last 10 errors, audit `{n, wrong_green}` | — |
| `POST /captures` | multipart: `meta` (`capture-meta/1`) + `audio` (WAV of the **whole ring buffer**, PCM s24le) | 202 `{capture_id, state:"received"}`, only after tmp write → sha check → header vs meta check → fsync → rename → DB commit. Same id with the same sha → 200 `{…, duplicate:true}` | 400 `invalid_meta` (r=false), 409 `id_conflict` (same id, different sha; r=false), 413 `too_large` (> 256 MB; r=false), 415 `unsupported_audio` (r=false), 422 `audio_mismatch` (sha, header or frame count ≠ meta; r=true), 503 `not_ready` (r=true), 507 `disk_low` (< 2 GB; r=true) |
| `GET /captures/{id}` | — | 200 `capture.v1` | 404 `not_found` |
| `GET /captures?needs_review=true` or `?state=inboxed`, `&limit=50` | — | 200 `{captures:[capture.v1]}` | — |
| `GET /captures/{id}/audio/{clip\|buffer}` | — | 200 `audio/wav` (Range supported); used by `/label` | 404 |
| `POST /captures/{id}/redeliver` | `{force:bool}` | 202 `{seq}`. Appends a non-stale `capture.insert`. Idempotent: if an undelivered insert is already pending, its `seq` is returned | 404, 409 `bad_state` (e.g. `received`) |
| `POST /captures/{id}/dismiss` | — | 200 (`inboxed` → `dismissed`) | 404, 409 `bad_state` |
| `GET /events?role=inserter\|observer&instance=<uuid>&after=<hint>&timeout=25` | — | 200 `{events:[event.v1], lease:"inserter"\|"observer", cursor}` | 400 `bad_request` |
| `POST /events/{seq}/ack` | `ack.v1` | 200; the same (seq, status) again → 200 | 404, 409 `not_lease_holder` |
| `POST /analyze` | `analyze-request.v1` `{request_id, path, region?:{start_s,end_s}}` | 200 `result.v1`. Synchronous, priority slot ahead of capture jobs. Cached on (realpath, size, mtime, analyzer_version) | 400 `not_absolute`, 404 `file_not_found`, 415 `unsupported_audio`, 504 `analysis_timeout` (60 s) |
| `POST /reviews` | `review.v1` | 201 `{review_id}`. Idempotent by `review_id`. Clears `needs_review` and audit | 400, 404 |
| `GET /label`, `GET /label/queue` | — | Labeling page and its queue | — |

### 3.2 Schemas (key fields; full JSON Schema in `contracts/`)

**`capture-meta/1`** (extension → service)
```json
{"schema":"capture-meta/1","capture_id":"<uuidv7>","captured_at":"2026-12-20T22:10:00Z",
 "client":{"name":"extension","version":"0.1.0"},
 "audio":{"sha256":"hex","sample_rate":48000,"channels":2,"format":"pcm_s24le","frames":8640000},
 "region":{"in_frame":7200000,"out_frame":8400000,"marked_with":"hotkey|global_hotkey|popup|last30"},
 "timeline":[{"frame":0,"kind":"track","youtube_id":"abc","title":"…","artist":"…"},
             {"frame":5100000,"kind":"track","youtube_id":"def","title":"…","artist":"…"}],
 "capture_health":{"dropped_quanta":0,"buffer_filled_s":180.0,"playback_rate":null},
 "samplette":{"page_url":"…","title":"…","artist":"…","year":1972,"youtube_id":"def",
              "key":"D minor","tempo":85.0,"scraper_version":1,"warnings":[]}}
```
- `timeline` kinds in v1: `track`. Kinds `seek`, `pause`, `play` and `rate` are reserved for F21.
- `samplette.key` and `samplette.tempo` may be null. Missing required fields go in `warnings` and are never thrown.

**`signals/1`** (stored inside `analysis-<n>.json` and in `snapshots.jsonl`; the gate re-scores from it)
```json
{"schema":"signals/1","active_s":71.5,"n_beats":118,"t_bt":87.01,"t_es":173.9,"c_es":3.55,
 "drift":0.006,"ibi_cv":0.012,"phase_jumps":0,
 "downbeat":{"n":29,"spacing_mode":4,"spacing_share":0.93,"anchor_s":0.412,"beats_per_bar":4},
 "sk_top":[["C major",0.41],["A minor",0.22]],"sk_margin":0.19,"sk_vote":0.83,
 "es_key":["C major",0.74],"t_meta":174.0,"k_meta":null,
 "health":{"dropped_quanta":0,"playback_rate":null,"timeline_present":true,"region_spans_tracks":false},
 "beats_clip_s":[0.412,1.101],"lsfit":{"period_s":0.6896,"intercept_s":0.412}}
```

**`result/1`** (`level` is required and non-null for `bpm`, `key`, `downbeat`, `system` and the clip; a contract test enforces this)
```json
{"schema":"result/1",
 "analyzer_version":{"service":"0.1.0","beat_this":"1.1.0/final0","skey":"80d9590","essentia":"2.1b6.dev1389",
                     "torch":"2.16.0","segmenter":1,"signals_schema":1,"thresholds":"2026-12-21a"},
 "segment":{"start_s":98.1,"end_s":180.0,"active_s":79.4,"bounded_by":["track","end"]},
 "bpm":{"value":174.0,"source":"samplette","warp_bpm":174.02,"level":"yellow",
        "candidates":[174.0,87.0],"reasons":["EST_OCTAVE","META_OCTAVE"]},
 "key":{"value":"C major","tonic":0,"mode":"major","source":"analysis","level":"green",
        "candidates":["C major","A minor"],"reasons":[]},
 "downbeat":{"level":"green","reasons":[]},
 "system":{"level":"green","reasons":[]},
 "level":"yellow","calibrating":true,"audit":false,
 "display":{"track_name":"Artist – Title","clip_name":"174 BPM? (87) · C maj","color_rgb":16770560},
 "warp":{"mode":"markers","clip_mode":"region",
         "markers":[{"beat_time":0.0,"sample_time":0.412},{"beat_time":64.0,"sample_time":22.48}]},
 "signals":{"schema":"signals/1"}}
```
- `warp.markers` times are seconds relative to the start of the file Live loads.

**`event/1`**
```json
{"seq":17,"type":"capture.insert","capture_id":"…","created_at":"…","created_offline":false,"stale":false,
 "payload":{"clip_path":"/Users/…/clip.wav","track_name":"…","clip_name":"…","level":"yellow",
            "color_rgb":16770560,"calibrating":true,"audit":false,"reasons":["EST_OCTAVE"],
            "warp":{"mode":"markers","markers":[…]},"result_ref":"analysis-1.json"}}
```
- Event types: `capture.insert` (inserter only; needs an ack) and `review.changed` (all roles; no ack; `payload:{capture_id}`).

**`ack/1`**: `{"instance":"uuid","status":"inserted|duplicate|inboxed|failed","readback":{…}?,"error":{"code","message"}?}`

**`review/1`**: `{"review_id":"uuid","capture_id":"…"|null,"path":"…"|null,"source":"needs_review|audit|label_page|apply","bpm_verdict":"correct|wrong|double|half|skip","true_bpm":87.0?,"key_verdict":"correct|wrong|relative|skip","true_key":"A minor"?,"downbeat_ok":true?}`

**`capture/1`**: `{capture_id, state, level, needs_review, audit, attempts, created_at, updated_at, result?:result/1, last_error?, synced_at?}`

**Colors.** green `0x3DC300`, yellow `0xFFE600`, red `0xFF3636`. Live snaps each one to its palette; F2 records the resulting `color_index` values.

**Key names.** C Db D Eb E F F# G Ab A Bb B; `tonic` 0–11 plus `mode`. Short form: `D min`, `F maj`.

### 3.3 Event log and long-poll semantics

- **Tables.**
  - `events(seq PK AUTOINCREMENT, type, capture_id, payload, created_at, created_offline, acked_at, ack_status, ack_instance)`, kept 30 days.
  - `cursors(role PK, seq, lease_instance, lease_seen_at)`.
- **Delivery.** An `inserter` poll returns up to 20 events with `seq > max(after, cursors.inserter.seq)`, in order. It returns as soon as there is ≥ 1 event; otherwise it returns `[]` at `timeout` (waiter wake-up < 100 ms after an append). The client's `after` is only a hint, so a lost device state never replays history.
- **Lease.** The latest instance polling with `role=inserter` becomes the holder (`lease_seen_at` = now). A holder silent for more than 60 s loses it.
  - Non-holders get `lease:"observer"`, receive only `review.changed`, and get 409 on ack.
  - The device must not re-poll as inserter while an op list is executing.
- **Ack.** Recorded per seq. The cursor advances to the highest seq for which every earlier `capture.insert` has an ack. All four statuses advance it:
  - `inserted` / `duplicate` → capture state `inserted`;
  - `inboxed` → `inboxed`;
  - `failed` → `insert_failed` (red `INSERT_FAILED`, alert).
- **Stale and offline.**
  - `created_offline = true` if no inserter poll happened in the 60 s before the append.
  - At delivery, `stale = created_offline ∨ (now − created_at > stale_after_s)`, with `stale_after_s = 7200` (config).
  - The device acks a stale event `inboxed` without inserting.
- **Crash ordering.** A device crash after insert and before ack causes redelivery → `find_clip_by_path` → `duplicate`. A service crash after the append and before the response: the event is in SQLite, so the next poll gets it.

### 3.4 Capture state machine: exactly one final state

```mermaid
stateDiagram-v2
  [*] --> received: POST 202 (fsynced)
  received --> analyzing: worker pick, attempts += 1 committed first
  analyzing --> received: child crash / 120 s timeout, attempts < 3
  received --> analysis_failed: pick with attempts == 3 (job not run)
  analyzing --> delivering: result + insert event in ONE txn
  analysis_failed --> delivering: red ANALYSIS_FAILED result + insert event (same txn)
  delivering --> inserted: ack inserted | duplicate
  delivering --> inboxed: ack inboxed (stale)
  delivering --> insert_failed: ack failed (+alert)
  inboxed --> delivering: redeliver(force)
  inboxed --> dismissed: dismiss
  insert_failed --> delivering: redeliver
  inserted --> delivering: redeliver (user deleted the track)
```

- **Final states (quiescent):** `inserted`, `inboxed`, `dismissed`, `insert_failed`. Extension-side terminal: outbox `dead`, which only happens on a non-retryable 4xx, so no service row exists.
- **Invariant I1.** Once all processes are up and queues are drained, every capture marked out by the user is in **exactly one** of those service final states **or** in extension `dead` (never both, never neither). Live holds **at most one** track whose clip `file_path` equals its `clip_path`.
- **Enforcement.** Every transition is `UPDATE captures SET state=:to WHERE capture_id=:id AND state=:from`, and 0 rows means a rejected transition, logged at ERROR. A table-driven test covers each allowed and each forbidden transition. F19 chaos asserts I1.
- **Extension outbox states.** `pending → uploading → done | dead`. An `uploading` record older than 2 min resets to `pending`. A `done` blob is deleted 24 h after the 2xx.

---

## 4. Analysis and confidence (exact; constants in `thresholds.toml`)

### 4.1 Segmentation (`audio/segment.py`)

1. **Boundaries.** Timeline `track` frames (YouTube id change), and silence runs ≥ `silence_min_s` = 1.5 s, measured as 50 ms mono frames with RMS < −50 dBFS. F21 adds seek, pause and rate kinds later.
2. **Run.** The contiguous run containing the region. If the region contains a `track` boundary: `REGION_SPANS_TRACKS` (system red) and run = the side holding the larger share of the region.
3. **Segment.** `run ∩ [c − 60, c + 60]` where `c` is the region centre, shifted to stay inside the run, up to `max_s` = 120 s.
4. **Empty timeline:** `TIMELINE_MISSING` (system yellow).
5. `active_s` = seconds of the segment above −50 dBFS. If `active_s < 1`: `SILENT_INPUT` (system red).

### 4.2 Signals (`estimators/*`; models loaded once in the child)

| Signal | Definition |
|---|---|
| Decode | soundfile → mono float32 → soxr resample per model. torchaudio I/O is never used |
| Beat This | `Audio2Beats(checkpoint_path=<local final0>, device="cpu", dbn=False)` → `beats`, `downbeats` (s) |
| Phase-jump split | `ibi = diff(beats)`, `med = median(ibi)`; split where `\|ibi − med\| > 0.35·med`; keep pieces with ≥ 4 beats. `phase_jumps` = number of splits |
| `t_bt` | `60 / s`, with `s` the shared slope of a least-squares fit `t_ij = a_j + s·i` over all pieces (one intercept per piece). Null if total beats < 8. **Never the median IBI** (50 fps grid bias up to +2.9%) |
| `drift` | CV (std/mean) of the LS BPM over consecutive non-overlapping 8-beat windows. Null if there are fewer than 2 windows |
| `ibi_cv` | `1.4826·MAD(ibi)/median(ibi)`; recorded, not scored |
| `t_es`, `c_es` | `RhythmExtractor2013(method="multifeature")`: LS fit over `ticks` with the same split rule. Its quantized `bpm` output is never used. `c_es` ∈ [0, 5.32] |
| Downbeat | Map each downbeat to its nearest beat index; `spacing` = diffs; `spacing_mode`, `spacing_share` = count(mode)/len; `n` = number of downbeats. `beats_per_bar = spacing_mode` if the downbeat is green, else 4 |
| Anchor | `anchor_s` (clip coords) = first downbeat ≥ 0 if the downbeat is green, else the first beat ≥ 0 |
| S-KEY | 22050 Hz mono, peak-normalized; windows of 20 s with a 10 s hop (one window if < 20 s). `p` = mean of the window softmaxes (24). `sk_top` = top 2; `sk_margin = p1 − p2`; `sk_vote` = share of windows whose argmax = top-1 |
| `es_key` | `KeyExtractor(profileType="edma")` → (key, strength). `temperley` and `bgate` recorded, not scored |
| Budget | `torch.set_num_threads(2)`, child at `nice 10`; peak child RSS < 2 GB on a 180 s buffer; warm extraction ≤ 10 s |

### 4.3 Relations and fusion (`scoring/agree.py`, `fuse.py`)

**Relations.**
- `bpm_rel(a,b)`, with `r = a/b` and `tol = 0.02`:
  - `same` if `|r−1| ≤ tol`;
  - `octave` if `|r/2−1| ≤ tol` or `|2r−1| ≤ tol`;
  - `third` if `|r/1.5−1| ≤ tol` or `|1.5r−1| ≤ tol`;
  - else `different`.
- `key_rel(a,b)`:
  - `same`: same tonic and mode;
  - `relative`: major tonic `t` ↔ minor tonic `(t+9)%12`;
  - `parallel`: same tonic, other mode;
  - `fifth`: same mode, tonic differs by 5 or 7;
  - else `other`.

**BPM fusion.**
- `A = t_bt`. If `t_bt` is null, `A = t_es` with `MODEL_FALLBACK`.
- If `t_meta` exists and `bpm_rel(A, t_meta) ∈ {same, octave}`: `value = t_meta`, `source = samplette`. Otherwise `value = A`, `source = analysis`.
- `m ∈ {½, 1, 2}` comes from `bpm_rel(value, A)`.
- **`warp_bpm = m · A`. The clip name shows `warp_bpm`** (rounded: an integer if within 0.05 of one, else 1 decimal). Invariant: name BPM == warp BPM (C2).
- Candidates (unique at 1%): `[value, A, t_es, t_meta]`, plus `2A` and `A/2` when any octave relation exists. Runner-up = the first candidate not `same` as `value`.

**Key fusion.**
- `A = sk1`. If `sk1` is null, `A = es_key` with `MODEL_FALLBACK`.
- If `k_meta` exists and `key_rel(A, k_meta) ∈ {same, relative}`: `value = k_meta`. Otherwise `value = A`.
- Candidates `[value, A, es_key, sk2, k_meta]` unique. Runner-up = the first candidate ≠ `value`.

### 4.4 Level rules (`scoring/rules.py`)

A dimension is **red** if any red rule fires. Otherwise it is **green** only if **all** green conditions hold. Otherwise it is **yellow**, with one reason per failed condition.

**Clip level** = worst of BPM, key, downbeat and system.

**BPM**

| Green iff ALL | Reason when it fails (yellow) |
|---|---|
| B-G1 `active_s ≥ 30` | `AUDIO_SHORT` |
| B-G2 `n_beats ≥ 16` | `FEW_BEATS` |
| B-G3 `bpm_rel(t_bt, t_es) = same` | `EST_OCTAVE` (octave), `EST_DISAGREE_META_RESOLVED` (third/different, but `t_meta` is same as one estimator), `MODEL_FALLBACK` (one estimator null) |
| B-G4 `c_es ≥ 1.5` | `LOW_BEAT_CONF` |
| B-G5 `drift` not null ∧ `drift ≤ 0.02` | `TEMPO_DRIFT` |
| B-G6 `phase_jumps ≤ 1` | `PHASE_JUMPS` |
| B-G7 `t_meta` absent ∨ `bpm_rel(t_bt, t_meta) = same` | `META_OCTAVE` (octave: value = meta), `META_DISAGREE` |
| B-G8 `playback_rate ∈ {null, 1.0}` | (red, below) |

| Red iff ANY | Reason |
|---|---|
| `active_s < 10` | `TOO_SHORT` |
| `t_bt` and `t_es` both null | `NO_BEATS` |
| `bpm_rel(t_bt,t_es) ∈ {third, different}` ∧ `t_meta` not `same` as either | `EST_DISAGREE` |
| `drift > 0.05` | `DRIFT_SEVERE` (warp switches to one marker per beat) |
| `playback_rate` known and ≠ 1.0 | `PLAYBACK_RATE` |

**Key**

| Green iff ALL | Reason when it fails (yellow) |
|---|---|
| K-G1 `active_s ≥ 30` | `AUDIO_SHORT` |
| K-G2 `key_rel(sk1, es_key) = same` | `EST_RELATIVE`, `EST_PARALLEL`, `EST_FIFTH`, `EST_DISAGREE_META_RESOLVED`, `MODEL_FALLBACK` |
| K-G3 `sk_margin ≥ 0.08` | `LOW_MARGIN` |
| K-G4 `sk_vote ≥ 0.6` | `LOW_VOTE` |
| K-G5 `k_meta` absent ∨ `key_rel(sk1, k_meta) = same` | `META_RELATIVE`, `META_DISAGREE` |
| K-G6 `playback_rate ∈ {null, 1.0}` | (red) |

| Red iff ANY | Reason |
|---|---|
| `active_s < 10` | `TOO_SHORT` |
| `sk1` and `es_key` both null | `KEY_FAILED` |
| `key_rel(sk1, es_key) = other` ∧ `k_meta` equals neither | `EST_DISAGREE` |
| `sk_margin < 0.03` | `VERY_LOW_MARGIN` |
| `playback_rate` known and ≠ 1.0 | `PLAYBACK_RATE` |

**Downbeat.** Green iff `n ≥ 3` ∧ `spacing_mode ∈ {3,4}` ∧ `spacing_share ≥ 0.8`. Otherwise yellow `DOWNBEAT_UNRELIABLE`; the anchor is then the first beat and the BPM part of the name gets `?`.

**System.**
- Red: `ANALYSIS_FAILED` (3 attempts), `REGION_SPANS_TRACKS`, `SILENT_INPUT`, `INSERT_FAILED`, `WARP_FAILED` (the last two are set by the service from the device ack).
- Yellow: `CAPTURE_DROPOUTS` (`dropped_quanta > 0`), `TIMELINE_MISSING`, `WARP_FALLBACK`.
- Recorded without changing the level: `ALERT_FAILED`.

**Knobs while n < 150 gold labels:** `c_es_min` 1.5, `drift_max` 0.02, `margin_min` 0.08. Everything else is a fixed rule.

```toml
# thresholds.toml
version = "2026-12-21a"
calibrated = false
[bpm]      rel_tol=0.02  active_green_s=30  active_red_s=10  n_beats_green=16  n_beats_min=8
           c_es_min=1.5  drift_max=0.02  drift_red=0.05  phase_jumps_max=1  phase_jump_split=0.35
[key]      margin_min=0.08  margin_red=0.03  vote_min=0.6  window_s=20  hop_s=10
[downbeat] n_min=3  spacing_share_min=0.8
[segment]  max_s=120  silence_dbfs=-50  silence_min_s=1.5
[audit]    modulus=5
[stale]    stale_after_s=7200  offline_window_s=60
```
(Shown in short form; the real file uses one key per line.)

### 4.5 Naming, warp, audit

**Clip name.** `"{bpm_part} · {key_part}"`.

| Case | BPM part | Key part |
|---|---|---|
| Green | `85 BPM` | `D min` |
| Non-green | `85 BPM? (170)`: value plus runner-up when one exists, else `85 BPM?` | `D min / F maj?` |
| Downbeat not green | adds `?` to the BPM part | — |
| No value | `?? BPM` | `?? key` |

- System red appends ` !`.
- **If the clip level is non-green and the name has no `?`, append ` ?`.** This is a property test.

**Track name.** `Artist – Title`, else `YouTube <id>`, else `Capture HH:MM`.

**Warp (`clip_mode=region`, the default).** Times are relative to `clip.wav`, which is the exact region.
- `P = 60/A`, `bar = beats_per_bar·P`, `k = max(1, floor((clip_len − anchor_s)/bar))`.
- Markers: `(0, anchor_s)` and `(beats_per_bar·k·m, anchor_s + k·bar)`. The second time is predicted by the LS fit of the piece holding the anchor.
- If the clip is shorter than the anchor plus one bar, the second marker is `(m, anchor_s + P)`.
- `DRIFT_SEVERE`: one marker per measured beat, `(j·m, b_j)`.
- `clip_mode=aligned` (static config; set only if S2 shows that audio before beat 0 is unsupported): the service writes `clip_aligned.wav` starting at `anchor_s`, the markers are shifted by `−anchor_s`, and the capture gets `WARP_FALLBACK`.

**Audit.**
- `audit = (level == green) ∧ calibrating ∧ int(capture_id[-4:], 16) % 5 == 0`. It is deterministic and testable (uuidv7 tail bits are random).
- The clip stays green; the device lists it under "Audit".

**Calibrating.** `calibrating = not thresholds.calibrated`. `calibrated = true` is committed only after `golden.yml` passes G3 with ≥ 30 gold greens.

### 4.6 Golden gate (`crate-golden`, `golden.yml`, ubuntu, no audio)

**Definitions (charter):**
- BPM wrong if `|value/label − 1| > 0.02`. Octave errors count as wrong.
- Key wrong unless the tonic and mode are exactly equal. Relative counts as wrong.
- A clip is wrong if any labeled dimension is wrong.
- Silent-error rate (SER) = wrong ∧ green / green, on **gold** labels only (`labels.csv`: user, audit, review, label_page).
- `silver.csv` (Samplette/Discogs-derived) is reported in its own section and **never gated**.

| Gate | Fails when |
|---|---|
| G1 | Any snapshot's estimator stamp (`beat_this, skey, essentia, segmenter, signals_schema`) ≠ the pinned stamp ("regenerate snapshots") |
| G2 | Any clip is newly wrong-and-green compared with `baseline.json` |
| G3 | ≥ 30 gold greens and SER > 5% |
| G4 | ≥ 30 gold labels and green fraction < 0.3 |
| G5 | Synthetic fixtures (extracted in CI with CPU torch) show any wrong-but-green |
| G6 | Any result lacks a level (schema) |

- **Report** (`docs/calibration-report.md` + CI artifact): per-class counts; SER with the Clopper–Pearson 95% upper bound; false-alarm rate (correct-but-flagged / flagged); calibration table (per level: n, accuracy); counts per reason; per-label-source breakdown; silver section. Fewer than 30 gold greens prints **"provisional: insufficient evidence"**.
- **Mutation test.** The CI job runs the gate with `tests/golden/mutant_thresholds.toml` (accept everything as green) against `tests/golden/known_wrong.jsonl` and **asserts a non-zero exit**.
- `crate-golden accept` rewrites `baseline.json`, so the diff is reviewable in the PR.

### 4.7 Required regression tests (from the critiques; each is a named test in F5/F4/F7/F6/F2)

| # | Input | Expected |
|---|---|---|
| T1 | BT 85, ES 170, meta 85 | BPM yellow `EST_OCTAVE`; value 85; candidates include 170; never green |
| T2 | S-KEY F major margin 0.12, edma D minor | key yellow `EST_RELATIVE` |
| T3 | BT 87, ES 174, meta 174 | value 174 (samplette); yellow `EST_OCTAVE`+`META_OCTAVE`; `m=2`; `warp_bpm`=174.0; name `174 BPM? (87)` |
| T4 | Frame-quantized steady beats at 140 and 171.43 (50 fps) | LS `t_bt` within 0.1%; a median-IBI implementation fails this test |
| T5 | Nocturne-like: BT 34.3, ES 101.7, c_es 1.10 | BPM red `EST_DISAGREE` |
| T6 | Relative key at margin 0.10, D minor vs F major | yellow (relative is never green at any margin) |
| T7 | Static harmony: downbeat on every beat (spacing_mode 1) | downbeat yellow, clip ≤ yellow, anchor = first beat |
| T8 | Buffer: song A 0–100 s, song B 100–180 s, region in B | segment ⊆ B |
| T9 | Region crosses the A/B boundary | system red `REGION_SPANS_TRACKS`; clip still inserted |
| T10 | `active_s = 29.9` with everything else perfect | never green |
| T11 | Property: for any signals, adding metadata never raises any level | holds |
| T12 | Property: name BPM == `warp_bpm`; non-green ⇒ name contains `?` | holds |
| T13 | Windowed S-KEY on 180 s | child peak RSS < 2 GB |
| T14 | Op list | contains no `clear_warp_markers`; markers are removed one by one through `remove_warp_marker` |
| T15 | Replay after a device crash before ack | second delivery acks `duplicate`; one track |
| T16 | `after=0` from a fresh device after acks | nothing replayed |
| T17 | Poison file | 3 attempts, then a red `?? BPM · ?? key !` insert; service stays up |

---

## 5. Device op-executor (`device/src/live/lom.js`, `node/plan.mjs`)

**Engine.** S2 tests both `v8` and `js`; its code is ES5 so it runs in both. F2 records the chosen engine in `docs/live-api-notes.md`. Ops run deferred, never inside an observer callback.

**Op whitelist.** `lom.js` rejects any op not in this list, and a unit test checks that.

| Op | Effect |
|---|---|
| `["find_clip_by_path", path]` | Scans session clip slots of all tracks. If found, it stops and replies `duplicate` |
| `["create_audio_track"]` | `create_audio_track(-1)` → `$track` |
| `["set_track_name", "$track", s]` | — |
| `["create_audio_clip", "$track", 0, path]` | → `$clip`, then checks `has_clip` |
| `["set_warping", "$clip", 1]` | Deferred; re-reads until it is 1 (≤ 1 s) |
| `["remove_existing_warp_markers", "$clip"]` | Reads `warp_markers`, calls `remove_warp_marker(beat_time)` on each (clears Auto-Warp markers). Only valid on `$clip` created in this op list, or on an Apply target after confirmation |
| `["add_warp_marker", "$clip", beat_time, sample_time]` | S2 (2026-12-20): use form B, a JSON string `{"beat_time","sample_time"}`; it works in both v8 and js. `sample_time` is in **seconds**. Safe in the same tick as `warping=1`. **Set ≥2 markers** (first downbeat and last measured beat): Live keeps an auto end marker at its own guessed tempo (it was off by 3.0% and 2.4%) |
| `["set_clip_color", "$clip", rgb]`, `["set_clip_name", "$clip", s]` | — |
| `["readback", expected]` | Returns track name, clip name, color_index, warping, warp_markers, file_path |

**Readback checks (ack `inserted` only if all pass).**
- Names equal.
- `color_index` equals the index S2 recorded for that level.
- `warping == 1`.
- Every planned marker is present with `beat_time` within 1e-6 and `sample_time` within 2 ms.
- `file_path == clip_path`.

**On failure after `create_audio_clip`.**
1. Retry the markers once.
2. If they still fail, keep the clip with Live's own warp, name it with ` !`, color it red, and ack `failed` with `{code:"WARP_FAILED"}` and the readback.
3. The service then marks the capture `insert_failed`, red, raises an alert, and allows redeliver.

**Guardrails.** Asserted by FakeLom tests and listed in SELFTEST.
- It only creates: a track at index −1, and a clip in slot 0 of that track.
- It never deletes tracks, clips or devices. It never calls `save`, never changes tempo or transport, and never touches other tracks.
- Automatic edits apply only to `$track`/`$clip` created in the same op list.
- **Apply (R5)** is the one exception, and the user starts it. It edits only the selected clip's name, color, warping and markers, never its track. If the clip already has more than 2 warp markers, the device asks "Replace your warp markers?" first. Live's undo covers it.

**Node side (`main.mjs`).**
- A per-instance uuid is persisted in the device. It polls `/v1/events?role=inserter`.
- For each `capture.insert`:
  - if `stale` → ack `inboxed`;
  - else `plan.mjs` → ops → `lom.js` → ack with the readback.
- It processes events one at a time, with a 15 s op-list timeout.
- Backoff 1 → 2 → 5 → 10 s. A status dot shows `service down`, `observer` or `ok`.
- Node restart: `node.script @autostart 1`; the status outlet restarts it with backoff (5 tries per 5 min), then shows "Node stopped – click to restart". Events wait in the service log meanwhile (R9).

**Panel (F14).**
- **Needs review:** `GET /captures?needs_review=true` on boot and on `review.changed`. Each item shows its reasons and Confirm / ×2 / ÷2 / pick candidate / type value buttons, which post `/reviews`.
- **Audit:** same controls, `source=audit`.
- **Inbox:** `GET /captures?state=inboxed`. Insert (`redeliver force`), Insert all, Dismiss.
- **Calibrating badge** while `/health.calibrating`.
- **Analyze-in-Live:** `observe.js` watches `live_set view detail_clip`. Audio clips use their `file_path`; MIDI or empty selections show "cannot analyze". `live.drop` handles dropped files. Both go to `POST /analyze` and show key, BPM and level. Apply runs the ops without `create_*`.

---

## 6. Features

Size: S ≤ 1 day, M 1–3 days, L 3–5 days for one developer pair. "Owns" lists the files the feature may create or edit. **No two features in the same wave own the same file.** Dependencies within a wave are only on contracts, never on unmerged code. Mocks come from `contracts/examples`.

### Wave 1: foundations and risk items (F0 merges first, the same day; F2 and F3 continue from the spike branches)

| F | Goal | R | Deps | Owns | Acceptance (testable) | Test approach | Size |
|---|---|---|---|---|---|---|---|
| **F0** Scaffold + toolchain + contracts | Repo skeleton, pinned Python env, vendored S-KEY, all schemas | R8, R1 | — | `Makefile`, `README.md`, `.gitignore`, `.python-version`, `contracts/**`, `service/{pyproject.toml,uv.lock,vendor/**}`, `service/src/crate_capture/{__init__,contracts}.py`, `service/tests/contract/**`, `docs/contract.md` | `uv sync --frozen` works on macOS arm64 and ubuntu (CPU torch); every valid example passes and every invalid one fails (pytest); `result` without a `level` fails; the nnAudio question is answered | pytest contract; `uv lock --check` | M |
| **F1** Base CI | PR checks per component | R8 | F0 | `.github/workflows/ci.yml`, `scripts/ci/branch_protection.sh` | Path-filtered jobs: service (ruff check + format check, pytest `-m "not slow and not mac"`), extension (tsc, vitest, `wxt build`, `wxt zip` artifact), device (Node 22 `node --test`), contracts (examples in all 3 suites), plist lint (`plistlib` on the rendered template). PR green in < 8 min; a deliberately failing test blocks merge (required checks set via `gh api`) | Throwaway PR with a failing test | S |
| **F2** Live op-executor + self-test (M1) | Fold S2 into the production executor | R4, R1 | S2 results | `device/src/live/lom.js`, `device/CrateCapture.amxd`, `device/test/lom/**`, `device/fixtures/**`, `device/tools/m1_insert.py`, `device/SELFTEST.md`, `docs/live-api-notes.md`; remove `device/spike/**` after porting | On Live 12.4.16 the self-test inserts the 120 BPM/0.25 s-lead and 93 BPM/0.5 s-lead fixtures at project tempos 97 and 120; readback passes (names, color_index, warping, markers ≤ 2 ms); in sync for 8 bars by ear; a second run gives `duplicate` and no new track; anchors with audio before beat 0 work (else `clip_mode=aligned` is decided and documented); engine (v8/js) and `add_warp_marker` form recorded; signed SELFTEST rows | FakeLom node:test for op list, whitelist, guardrails (T14); manual SELFTEST | L |
| **F3** Extension capture core | Fold S3 into durable capture | R2, R9 | S3 results | `extension/**` except the F9/F10 files below: `wxt.config.ts`, `package.json`, `entrypoints/offscreen/**`, `public/ring-worklet.js`, `lib/{ring,wav,mark,meta,outbox,uuidv7,log}.ts`, `tests/unit/**`, `tests/e2e/**`, `docs/capture-notes.md` | Arm by action click (and hotkey if S3 shows it works); the tab stays audible; 180 s ring; `Alt+Shift+S` toggle and global `Ctrl+Shift+9`; out with no in = last 30 s; WAV PCM s24le byte-exact header; sha256; meta assembled with the timeline (a generic `timeline` message handler stamps frames); record written to IndexedDB **before** any upload; Playwright (`--allowlisted-extension-id`): region length ± 50 ms, 440 Hz peak ± 1 Hz, survives 3 SPA next-sample clicks; LNA result recorded | vitest + Playwright (S3 suite) | L |
| **F4** Estimators | Audio → `signals/1` | R3 | F0 | `service/src/crate_capture/{audio/io.py,estimators/**}`, `service/models/manifest.toml`, `service/golden/synthetic/**`, `service/tests/unit/estimators/**` | Synthetic LS BPM within 0.1% at 70/85/92/128/140/171.43/174 (T4); phase-jump fixture detected; windowed S-KEY with vote; RSS < 2 GB (T13, `slow`/mac); warm ≤ 10 s on the Mac; model fetch verifies sha and works with the network blocked afterwards | pytest (`slow` marks real models) | L |
| **F5** Scoring (pure) | Fusion, levels, names, warp, audit | R1, R3, R4 | F0 | `service/src/crate_capture/{scoring/**,thresholds.toml}`, `service/tests/unit/scoring/**`, `docs/confidence.md` | One table case per reason code and per fusion branch; T1–T3, T5–T7, T10–T12 pass; marker math within 1 ms; audit is deterministic and 20% ± 5% over 1000 ids | pytest table tests + hypothesis property tests | M |

### Wave 2: service core, transport, extension plumbing, gate

| F | Goal | R | Deps | Owns | Acceptance | Test | Size |
|---|---|---|---|---|---|---|---|
| **F6** Service core + event log + stub pipeline | Persist-before-ack, event log, cursor, lease, stale/Inbox, health. The stub emits a red `ANALYZER_UNAVAILABLE` insert with `clip.wav` = region | R2, R4, R9 | F0 | `service/src/crate_capture/{app,config,cli,logging,library,events,pipeline_stub,alerts,sync}.py` (`alerts`/`sync` as no-op stubs), `store/**`, `api/{captures,events,health}.py`, `service/tests/{unit/api,integration/events}/**` | Every endpoint and error code in §3.1; 202 only after fsync (fault injection); `kill -9` mid-upload leaves no row and the tmp file is swept at start; T16; two inserters → the older gets 409; long-poll wakes < 100 ms; stale and offline flags per §3.3; state-machine CAS table test; app auto-includes `api/*` routers | TestClient, tmp HOME, fault injection | L |
| **F7** Segmentation + clip cut | §4.1 | R2, R3, R1 | F0 (F4 io API by contract) | `service/src/crate_capture/audio/{segment,cut}.py`, `service/tests/unit/segment/**` | T8, T9; silence split; `TIMELINE_MISSING`; `SILENT_INPUT`; `clip.wav` frame-exact to the region | pytest on generated buffers | M |
| **F8** Device brain | Long-poll, lease, plan, ack, Inbox ack, backoff, Node restart | R4, R9 | F2 op names (contract) | `device/src/node/{main,plan,client}.mjs`, `device/test/node/**` | Plan equals the golden op list for each example event; ack only after readback; stale → `inboxed`; observer never inserts; a service restart mid-poll recovers; T15 with FakeLom; exposes a `registerUi()` hook | node:test with a fake server and FakeLom | M |
| **F9** Uploader + badge + popup | SW-owned retries, dead letters, status UI | R2, R9, R1 | F3 | `extension/entrypoints/{background.ts,popup/**}`, `extension/lib/{uploader,api,badge}.ts`, `extension/tests/unit/uploader/**` | Service down 10 min → every capture uploads exactly once, in order; Chrome restart with pending records → delivered; 400/409/413/415 → `dead` + Download WAV + Retry; SW killed mid-upload → no duplicate; badge states: red/yellow review count, grey pending count, grey `!` after 2 min unreachable, `OFF` when disarmed; popup shows "calibrating" | vitest + fake-indexeddb + fetch mock | M |
| **F10** Samplette scraper + track timeline | Metadata and track-change events | R2 | F3 (message contract) | `extension/entrypoints/samplette.content.ts`, `extension/lib/{scrape,selectors}.ts`, `extension/tests/fixtures/pages/**`, `extension/tests/unit/scrape/**` | 5 saved pages → exact expected JSON; missing fields → `warnings`, never throws; an SPA next-sample emits one `track` event with the new id; records whether Samplette seeks within videos (input to F21); no automation of Samplette (ToS §6) | vitest with jsdom fixtures | S |
| **F11** Golden harness + gate | §4.6 | R1, R8, R3 | F4 signals schema, F5 | `service/src/crate_capture/golden/{cli,snapshot,eval,report}.py`, `service/golden/{labels.csv,silver.csv,snapshots.jsonl,baseline.json}`, `.github/workflows/golden.yml`, `service/tests/golden/**`, `docs/calibration-report.md` | G1–G6 each shown failing on a crafted input; the mutation test exits non-zero; the report has every section in §4.6; "provisional" printed below 30 gold greens; silver never counted | pytest + workflow run | M |

### Wave 3: the full loop, UI, alerts, ops

| F | Goal | R | Deps | Owns | Acceptance | Test | Size |
|---|---|---|---|---|---|---|---|
| **F12** Analysis pipeline + `/analyze` | Worker subprocess, attempts, real results, insert emission | R3, R1, R9, R5 | F4–F7 | `service/src/crate_capture/{worker/**,pipeline.py,api/analyze.py}`, `service/tests/{integration/pipeline,chaos/worker}/**`; deletes `pipeline_stub.py` | Spawned child loads models once (nice 10, 2 threads, 120 s timeout); attempts committed before dispatch; T17; killing the child mid-job → exactly one event; result and event in one transaction; audit flag set; p95 ingest → event < 15 s for 180 s (Mac); `/analyze` sync with priority, 504 at 60 s, cache hit; 3 analyses while Live plays a busy set → no audible dropouts (manual, recorded) | pytest integration with real models (`slow`), chaos kill | L |
| **F13** Alerts | macOS notification channel | R1 | F6 (stub interface) | `service/src/crate_capture/alerts.py`, `service/tests/unit/alerts/**` | Yellow/red → one notification, coalesced ≤ 1 per 10 s ("3 captures need review"); green → none; osascript called with an argument list (no shell); failure → `ALERT_FAILED` recorded, ERROR log, `/status` error; LaunchAgent visibility checked on the Mac (fallback `terminal-notifier` if `osascript` is silent) | pytest with a mocked runner; manual check | S |
| **F14** Device UI | Needs review, Audit, Inbox, calibrating, analyze-in-Live, Apply | R5, R1, R9 | F8, F2; F12/F17 by contract | `device/src/node/ui.mjs`, `device/src/live/observe.js`, `device/CrateCapture.amxd` (UI), `device/test/ui/**` | node tests for review/audit posts and Apply ops (no `create_*`); SELFTEST rows: select → result within 60 s for a 4-min file; drop works; MIDI → "cannot analyze"; Apply is idempotent with a confirm on > 2 markers; yellow event → review list; audit → `/reviews` `source=audit`; Inbox Insert / Insert all / Dismiss | node:test + manual SELFTEST | L |
| **F15** Install / upgrade / rollback / doctor | launchd ops, R7 | R7, R9 | F6 | `scripts/{install,upgrade,rollback,uninstall,smoke}.sh`, `scripts/launchd/com.cratecapture.service.plist.tmpl`, `service/src/crate_capture/doctor.py`, `docs/{setup,operations}.md` | Fresh-HOME install → `/ready` within 30 s; `kill -9` → back within 10 s (KeepAlive); upgrade then rollback leaves the DB intact; upgrade auto-reverts if `/ready` fails in 60 s; uninstall keeps the library; refuses an iCloud library path; `doctor` checks: launchd loaded, `/ready`, model sha, disk free, oldest non-final age / unacked events | bats-style shell tests in tmp HOME on macOS (nightly) + plist lint | M |
| **F16** Sync folder | R6 copy-out | R6 | F6 (stub) | `service/src/crate_capture/sync.py`, `service/tests/unit/sync/**` | Copies to `sync_dir/YYYY/MM/<id>/` (tmp + rename + sha); retries every 5 min; folder absent for 20 captures → insert latency within 5% and nothing copied; folder appears → all copied, checksums match; never writes into the library | pytest with a tmp folder toggled | S |
| **F17** Reviews + labeling page | Labels from use; audit loop | R1, R8 | F6, F11 | `service/src/crate_capture/{reviews.py,api/reviews.py,api/label.py,web/label.html,golden/export.py}`, `service/tests/unit/reviews/**` | `/reviews` idempotent; clears `needs_review`; `/label` loops `clip.wav` with a metronome at each BPM candidate (and ×2/÷2) and a drone per key candidate; buttons correct/×2/÷2/tap/pick/skip; queue order: needs_review, then audits, then unlabeled with metadata prefill; `crate-golden export` writes gold rows (user-confirmed) and silver rows (metadata only), copying signals with no re-extraction; 10 clips labeled in < 5 min (timed bench) | pytest + manual bench | M |

### Wave 4: release, end to end, freeze

| F | Goal | R | Deps | Owns | Acceptance | Test | Size |
|---|---|---|---|---|---|---|---|
| **F18** Release + nightly + service bundle | CD | R8, R7 | F1, F11, F15 | `.github/workflows/{release,nightly-macos}.yml`, `scripts/build_release.sh` | On a `v*` tag: reuses ci + golden (`workflow_call`); assets = extension zip, `crate-capture-service-<tag>.tar.gz` (src, `uv.lock`, vendor, manifest), frozen `CrateCapture.amxd`, `beat_this-final0.ckpt` mirror, calibration report, `SHA256SUMS`; nightly macos-15: install into a tmp HOME + estimator smoke + RSS check; a `v0.0.1-rc1` tag produces all assets | Tag on a test branch | M |
| **F19** E2E + chaos | Prove I1–I3 | R9, R1 | F6, F8, F9, F12 (fakes ok) | `service/tests/e2e/**`, `tools/{fake_extension,fake_device}.py` | Scenarios: kill the service mid-ingest; kill the child mid-analysis; kill the device before ack; service down 10 min at upload. Each capture ends in exactly one final state (I1); zero duplicate inserts; red + alert on failures | pytest e2e on ubuntu with real estimators on synthetic audio | M |
| **F20** Freeze + Mac acceptance | Release candidate on the user's Mac | All | All | `device/CrateCapture.amxd` (frozen), `device/SELFTEST.md` (results), `docs/testing.md`, `.team/release/**` | Frozen device loads from the default template and Node boots; full SELFTEST signed (date, Live version, build hash); Samplette hotkey → track in Live < 20 s after the out-mark, flagged correctly; all four alert channels seen for a yellow capture | Manual with the user | S |

**Deferred: F21 YouTube-frame timeline** (seek, pause, play and rate events from the embed frame). It moves into wave 3 only if F10 shows that Samplette seeks within videos (leader decides). Until then, phase-jump splitting plus the drift rules keep the worst case at yellow or red, never wrong-green.

**Spike fold-in.**
- `team/s2-live-insert` becomes the F2 branch base: `insert.js` → `lom.js`, `computeMarkers` → covered by F5 (the service owns the math; the device only executes markers), FakeLom tests kept.
- `team/s3-tab-capture` becomes the F3 base: `wav.ts`, `ring-worklet.js`, offscreen and the e2e suite are kept.
- Spike findings are written into `docs/live-api-notes.md` / `docs/capture-notes.md` before F2/F3 acceptance.
- Any S2/S3 finding that changes a contract (marker call form, `clip_mode`, hotkey arming, LNA) is reported to the leader and changes this spec, not just code.

---

## 7. Delivery and rollout

| Wave | Ships | User test on the Mac (≤ 8 steps) |
|---|---|---|
| W1 (M1 + capture) | F0–F5 | 1. `make fixtures`. 2. In Live, drag `device/CrateCapture.amxd` (dev) onto Master. 3. Click **Self-test**: all rows PASS. 4. Listen to 8 bars at 97 and 120 BPM: clicks on the grid. 5. Click Self-test again: "duplicate", no new track. 6. `chrome://extensions` → Load unpacked `extension/.output/chrome-mv3`. 7. On Samplette, click the action (Arm), press Alt+Shift+S twice. 8. Popup → Download WAV: it plays your region |
| W2 (M2) | F6–F11 | 1. `make dev` (service on :47823). 2. Reload the extension. 3. Capture on Samplette. 4. A red `?? BPM · ?? key !` track appears in Live (stub). 5. Quit the service, capture twice, restart it: both arrive, once each. 6. Close Live, capture, reopen Live: the capture sits in the device Inbox → Insert. 7. Badge shows the review count |
| W3 (M3 + M4) | F12–F17 | 1. `scripts/install.sh v0.3.0` (launchd). 2. Load the extension from `…/extension/current`. 3. Capture 5 Samplette samples: warped tracks with names and colors; greens show "calibrating". 4. Yellow/red → notification + Needs review + badge. 5. Answer one audit prompt. 6. Click any audio clip in Live → key/BPM/level → Apply. 7. Open `http://127.0.0.1:47823/label`, label 5 clips. 8. Set the sync folder in `config.toml`: copies appear |
| W4 (release) | F18–F20 | 1. `scripts/upgrade.sh v1.0.0`. 2. Drag the frozen device into the default template and save the template. 3. Run SELFTEST.md and sign it. 4. One real capture end to end. 5. `scripts/rollback.sh`, then `upgrade.sh` again: still works |

- **Deploy.** `install.sh`/`upgrade.sh` install a **release tag or bundle** into `releases/<tag>`, never the working tree:
  1. `uv sync --frozen`, then fetch the models (sha).
  2. Flip `current`.
  3. `launchctl bootstrap|kickstart -k gui/$UID/com.cratecapture.service`.
  4. Wait for `/ready`.
  5. Copy the extension build to `extension/current`, keeping `prev`.
  6. Copy the `.amxd` to the User Library, keeping `.prev`.
- **plist.** `ProgramArguments=[current/.venv/bin/crate-capture, serve]`, `RunAtLoad`, `KeepAlive={SuccessfulExit:false}`, `ThrottleInterval=10`, `Nice=5`, env `CRATE_CAPTURE_HOME`, `TORCH_HOME=<state>/models`, `PATH` including `/opt/homebrew/bin`, logs in `~/Library/Logs/crate-capture/`.
- **Rollback.**
  - Service: `scripts/rollback.sh` points `current` back and runs `kickstart -k`. Migrations are additive only; `upgrade.sh` takes `sqlite3 .backup` first.
  - Extension: copy `prev` → `current`, then Reload.
  - Device: restore `CrateCapture.amxd.prev`.
  - Thresholds: revert the single commit; G2 re-checks against `baseline.json`.
  - Data: the library is never touched by upgrade, rollback or uninstall.
- **CI cost.** PRs run on ubuntu only. macOS (10× minutes) runs nightly and on tags. No self-hosted runner.

---

## 8. Open questions for the user (3)

1. **Samplette ToS §6** literally bans recording audio and scraping metadata. The tool is personal, user-initiated and one capture at a time, with no automation or harvesting. Do you accept that risk for your account? (The design assumes yes.)
2. **Public datasets for a head start on calibration:** may we download GTZAN (with Rhythm/Key annotations) and GiantSteps Key/Tempo, about 2–3 GB, kept locally? They would be secondary evidence only and never count toward "verified".
3. **Clip name when Samplette's tempo is close but not identical** (e.g. Samplette 85, measured 85.6): the clip name shows the tempo the clip is actually warped to (85.6), and the panel shows "Samplette: 85". OK, or would you rather the name show 85?

---

## 9. Traceability (R → features → tests)

| Req | Features | Tests proving it |
|---|---|---|
| R1 confidence + alerts + gate | F5, F11, F12, F13, F9 (badge), F14 (list/audit), F2 (color/name readback), F17 | G6 contract test (no level-less result); T1–T3, T5–T7, T10–T12 property and table tests; G1–G5 + the mutation test in `golden.yml`; F13 notification tests; F9 badge vitest; F2 readback of color and `?` name; F14 SELFTEST review list; F19 failure → red + alert |
| R2 capture | F3, F9, F10, F6, F7 | Playwright region ± 50 ms, PCM s24 header, 440 Hz ± 1 Hz, SPA survival; outbox before upload; whole buffer persisted (F6 integration); 5-page scrape fixtures; T8/T9 |
| R3 analysis + fusion | F4, F5, F7, F11, F12 | LS BPM synthetic (T4), fusion table per branch, runner-up present when flagged, golden accuracy report (BPM, key, downbeat F-measure) |
| R4 insert | F2, F8, F5 (warp/name), F6 (events) | FakeLom op-list goldens; SELFTEST: names, color, warping, markers ≤ 2 ms, 8 bars in sync at 97/120, duplicate; T12 name == warp BPM |
| R5 analyze-in-Live | F12 (`/analyze`), F14 | `/analyze` TestClient (same scorer); node tests for Apply ops; SELFTEST select/drop/MIDI/Apply idempotent |
| R6 sync copy | F16 | Folder absent → latency within 5%; reappears → all copied, sha match |
| R7 local, $0 | F15, F18, F20 | Fresh-HOME install + `/ready`; plist lint; `kill -9` restart; frozen `.amxd` loads in a clean set; dependency audit in `docs/setup.md` (no paid service) |
| R8 CI | F0, F1, F11, F18 | Failing-test PR blocked; golden gate + mutation red; release assets on an rc tag; nightly macOS green |
| R9 robustness | F3/F9 (outbox), F6 (persist, log, cursor), F8 (queue via server, restart), F12 (attempts), F14 (Inbox), F19 | T15–T17; fault-injected fsync; service down 10 min; Node killed → delivered once; I1 chaos suite |

Device-dependent rows (R4, R5, parts of R1 and R9) reach "verified" only with a signed SELFTEST (DoD). R1 and R3 reach "verified" only when G3 passes on ≥ 30 gold greens.


## S2 results folded in (leader, 2026-12-20)
- The S2 spike ran in Live 12.4.16; results are in `team/s2-live-insert` `.team/features/S2/bench.md`.
- Audio before beat 0 is fine: beat 0 was placed 0.25 s and 0.5 s into the file and it worked. **`clip_mode=region` (the exact user region) stays; `aligned` is not needed.**
- The op-executor must write a second warp marker at the analysed BPM, otherwise Live's guessed tempo wins.
- In Live, `patcher.filepath` is the device folder. Never hand-write the `"project"` block in an `.amxd`: it crashed Live.

## S3 results folded in (leader, 2026-12-20)
- The S3 spike is on branch `team/s3-tab-capture` and `.team/features/S3/bench.md`. Capture is lossless: correlation 1.000, duration within ±5 ms, the 180 s ring wraps cleanly, and a 47.6 MB POST to 127.0.0.1 works.
- The manifest **must** include `host_permissions: ["http://127.0.0.1/*"]`. Without it the POST fails as CORS. With it there is no local-network prompt.
- Write the WAV at `ctx.sampleRate`, which is the output device rate. The service resamples.
- **New R1 rule (F3/F7):** a muted tab records pure digital silence with no error. If a capture's peak is 0, or the tab is muted, it raises a red alert `SILENT_CAPTURE` and is never analysed.
- **The hotkey alone arms capture (user probe, 2026-12-20).** The first press of ⌥⇧S on an unarmed tab armed it in 26 ms and marked in; the second press marked out (5.78 s, which matches the 5.79 s wall clock). No click is needed. Mac users see Alt as ⌥ Option, so the docs and UI show ⌥⇧S.

## Amendments after the quality review (leader, 2026-12-20). These override earlier sections.
- **B1, the extension badge data path.** `GET /v1/status` gains `needs_review: {red: n, yellow: n}`. The extension service worker reads it with `chrome.alarms` every 30 s and after every upload ack. The badge shows the red count (red background); if there are no reds it shows the yellow count (amber); otherwise it is empty. If the service is unreachable it shows a grey "!". F6 adds the field and its contract test. F9 implements the badge and tests it against a mocked `/status` for all four states.
- **B2, file ownership between F3 and F9.** F3 owns a minimal `entrypoints/background.ts` (arm on action click and on the hotkey, mark in/out, upload, outbox) and a minimal `entrypoints/popup/` (Arm, Download WAV, last-capture status). F9 (wave 2) extends both files and owns the badge, the review list and settings. In wave 2, F9 is the only feature that touches those files.
- **M1, macOS CI cost.** To stay at $0, the macOS job runs weekly (Sunday) plus on `v*` tags, not nightly. Linux CI runs on every PR.
- **M2, R2 proof.** F3's Playwright suite runs in a `capture-e2e` job on `ubuntu-latest` under `xvfb-run`, with headed Chromium, `--mute-audio` off and a PulseAudio null sink, on PRs that touch `extension/**`. If tab capture doesn't work on the runner, the job is marked local-only: R2 is then "tested (local)" and `docs/test-local.md` lists the command.
- **M3/Q7, accuracy.** The downbeat F-measure claim is dropped; downbeat is reported as the `downbeat_ok` rate. Two regression gates are added to `golden.yml`: BPM accuracy (within ±2% or the octave class as labelled) and key-exact accuracy may not fall more than 2 points below `baseline.json`. `golden.yml` runs on every PR (snapshots only, under 2 min).
- **M4, the meaning of META_RESOLVED.** If metadata agrees with one estimator (ES or a key model) but not with A, the fused value becomes the agreeing pair's value, reason `META_RESOLVED`, capped at yellow. The warp uses the beats rescaled to that value (octave factor only; a non-octave disagreement makes the result red, `ESTIMATOR_CONFLICT`). The same applies to key, with the reason `KEY_META_RESOLVED`. Add tests T18 (BPM) and T19 (key).
- **Minor items:**
  - m1: if `calibrated=true` and there are fewer than 30 gold greens, G3 fails.
  - m4: `/analyze` builds its timeline from the Live clip (file path, start and end markers). With that it can reach green. A clip with no `file_path` is red: `UNSAVED_CLIP`.
  - m5: if analysis fails, there is no warp and no rename. The track is coloured red and named `"? <original name>"`, with reason `ANALYZER_UNAVAILABLE`.
  - m6: F2 asserts that the three alert levels get three distinct `color_index` values.
  - m8: the public datasets in `~/Dev/crate-capture-data` feed F11 as secondary evidence; §8 Q1 and Q2 are answered.
  - The remaining minors are deferred to `followups.md`.
- Reconciling m5 with T17: when analysis fails on a **new capture** insert, the clip is named `?? BPM · ?? key !` and coloured red (T17). When it fails on an **existing Live clip** (`/analyze`), the clip is not renamed apart from a `? ` prefix on its current name.

## Wave 1 clarifications (leader, 2026-12-20, from the assurance test plans). These override earlier text.
- **Contracts (F0):**
  - Add `status.v1.json`, which includes `needs_review: {red, yellow}` (B1).
  - `capture.level` is absent until a result exists.
  - Reason codes stay a pattern (`^[A-Z][A-Z0-9_]+$`). The canonical registry is the table in `docs/confidence.md` (owned by F5), and a test asserts that every code the code base emits is listed there.
  - Where the amendment names and §4.4 names differ, the amendment names (M4) win.
- **F1:**
  - F1 owns `ci.yml`, including the `capture-e2e` job definition.
  - Each component consumes the contract examples in its own test suite: pytest for the service, vitest for the extension, node:test for the device.
  - Before relying on branch protection, check #83. If it is unavailable, CI still runs and merging is gated by the leader's merge rule.
- **F2:**
  - Readback asserts that the clip's marker set **equals** the planned set (±2 ms), so leftover Live markers are a FAIL. The executor clears existing markers first.
  - If clip creation fails, the device does not delete the new track. It names it `? capture failed` and colours it red.
  - SELFTEST records the snapped `color_index` for each level and asserts all three are distinct.
- **F3:**
  - `SILENT_CAPTURE` uses `capture_health.peak` and `tab_muted` (in F0). Peak is computed over the marked **region**, not the whole buffer.
  - Timeline frames are absolute and monotonic since arming, so a ring wrap needs no rebasing. Region start is `max(in, oldest)`, and if it was clamped the capture gets `clampedStart`.
  - The hotkey on an unarmed tab arms it and marks in (proven by the user's probe).
- **F4:**
  - All times are in seconds from the start of `clip.wav`.
  - Clips shorter than 20 s use a single S-KEY window, so `sk_vote` is not computed and key confidence is capped at yellow (`KEY_SINGLE_WINDOW`).
  - CI never loads the S-KEY weights (non-commercial licence). CI scores committed signal snapshots only, and model smoke tests run locally or on the macOS weekly job with a cached download.
- **F5:**
  - M4 overrides T11 where they conflict.
  - Metadata agrees with an estimator when they are within 4% (not 2%) or within ±0.5 BPM, whichever is larger. T18 uses that tolerance.
- **SILENT_CAPTURE (F3 finding, 2026-12-21):** muting a tab does not silence tab capture (peak 0.50 with the tab muted). The rule is **peak only**: if the region's peak is 0, the capture is red `SILENT_CAPTURE`. `tab_muted` is recorded but has no effect on the level. capture-meta gains `capture_health.buffer_start_frame` and `clamped_start`.
