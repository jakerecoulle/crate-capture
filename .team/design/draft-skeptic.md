# Draft: skeptic / red team (revised, round 3)

Author lens: attack the approved design's assumptions, measure what can be measured now, then propose the design I'd actually bet on. This revision follows the decision log up to the 2026-12-20 entries: long-poll with a server cursor; octave relation with metadata uses the metadata value at most yellow; downbeat doubt caps at yellow; subprocess analysis; whole ring buffer uploaded; rules-based green with a "calibrating" badge and a 1-in-5 green audit; LS-fit BPM; windowed S-KEY; gate ≤ 5% with ≥ 30 greens; no self-hosted runner. Where I still disagree, I say so in §8.

Legend: **[V]** verified in this session (command run or doc read). **[U]** unverified; must be proven by the owning feature before dependent work starts.

---

## 0. Evidence gathered

Environment: scratch venv, uv 0.14, CPython 3.12.16, arm64, macOS 26. Test audio: a 3-min synthetic 92 BPM D-minor click + pad, and S-KEY's own test file (Chopin nocturne in E-flat major). Combined with `spike-deps.md`.

| # | Finding | Evidence | Consequence |
|---|---|---|---|
| E1 | `pip install skey` installs an unrelated package ("SecureKey test"). Deezer S-KEY is not on PyPI. | [V] PyPI JSON | Vendor S-KEY inference code (MIT) plus `skey.pt` under `service/vendor/skey/`, pinned to SHA 80d9590. |
| E2 | `detect_key()` returns only the argmax. The model internally gives a 24-way probability vector (sums to 1). | [V] | Margin is available through the internals. Probabilities are diffuse on real music (nocturne: correct at p1 = 0.27, p2 = 0.18), so thresholds must be calibrated. |
| E3 | S-KEY peaks at **≈ 5 GB RSS** on a 180 s clip. Beat This! ≈ 0.8 GB, Essentia ≈ 0.5 GB. | [V] getrusage per stage | Windowed S-KEY (20 s window, 10 s hop) brings the process peak to ≈ 1.8 GB (decision log). |
| E4 | Windowing changes S-KEY's answer on short material: nocturne full file correct, 20 s windows wrong (F minor). | [V] | Window length is a calibrated parameter. The per-window vote share is a free stability signal. |
| E5 | **Median-IBI BPM is biased by Beat This!'s 50 fps grid.** On frame-quantized steady beats: 140 → 142.86 (+2.04%), 171.43 → 176.47 (+2.94%), 92 → 90.91 in the real run. An LS fit is exact to 0.001. Essentia's tick median has the same problem at an 11.6 ms hop (174 → 172.27, seen in spike-deps). | [V] | BPM = 60 / slope of an LS fit of beat index vs time, for both estimators (decision log). |
| E6 | Synthetic fixtures don't exercise the models: S-KEY says A minor on a D-minor pad, and Beat This! marks every click beat as a downbeat. | [V] | Synthetic fixtures only prove plumbing, and the CI report must say so. |
| E7 | Warm latency (CPU, 3-min file): Beat This! ≈ 3 s, windowed S-KEY ≈ 1 s, Essentia ≈ 1.5 s. Cold model load ≈ 5 s. | [V] | Load models once in the analysis subprocess, never per job. |
| E8 | Beat This! fetches 81 MB from `cloud.cp.jku.at` on first use. | [V] | Mirror it as a release asset, pin its sha256, and fetch at install. Nothing goes over the network at analysis time. |
| E9 | Essentia ≥ dev1438 ships only cp314 wheels; `2.1b6.dev1389` has cp312 (macOS arm64 and manylinux). A torch upgrade isn't forced: spike-deps resolved torch 2.16 via uv overrides. | [V] | Pin Python 3.12 + essentia dev1389 + `uv.lock`. Vendoring S-KEY removes its over-pins, so torch moves on our schedule behind the gate. |
| E10 | Licenses: Essentia AGPL-3.0. Beat This! MIT (code and weights). S-KEY code MIT, **S-KEY weights non-commercial research only**. | [V] READMEs | Fine for personal local use. This blocks v2 cloud or any distribution until revisited. Essentia stays behind two modules so it can be dropped. |
| E11 | Live 12.4.16 bundles Max 9.1.5 with `v8` and `js`, plus Node for Max at **Node 22.18.0**. | [V] | Device Node code targets Node 22 with global `fetch`, zero `node_modules`. |
| E12 | LOM: `create_audio_clip(abs path)`; `add_warp_marker` takes a dict `{beat_time, sample_time}` with sample_time in seconds; `warping` set is deferred. **There is no `clear_warp_markers`**; use `remove_warp_marker(beat_time)` per marker. | [V] docs; JS call form [U] | F-LIVE spike settles the call form, the deferred-warp race and Auto-Warp pre-markers. |
| E13 | tabCapture: stream id is single-use and short-lived; capture mutes the tab; capture survives navigation; arming needs invocation of the extension (action click); `--allowlisted-extension-id` exists for tests. | [V] Chrome docs | Arm by click. Hotkeys only mark. Playwright e2e uses the flag. |
| E14 | Offscreen document with `AUDIO_PLAYBACK` closes after 30 s of silence. Other reasons have no limit. Only `chrome.runtime` is available inside. | [V] | Use `USER_MEDIA` only. |
| E15 | `chrome.commands`: global commands work only with `Ctrl+Shift+[0-9]`; at most 4 suggested shortcuts. | [V] | Offer an optional global mark key so the user can mark while Live is in front. |
| E16 | Local Network Access prompt (Chrome 142): extensions with host permissions reportedly unaffected. | [U] forum | The F-CAP spike checks it. |
| E17 | macOS runners bill at 10× on private repos. | [V] | PR CI is ubuntu-only. macOS runs nightly or on tags. |
| E18 | Samplette uses the YouTube iframe player. Its ToS §6 prohibits bots, scraping metadata, and recording or stream-ripping audio. | [V] page and ToS | See §9 (dataset question) and risk R-TOS. |

---

## 1. Attacks on the approved design (status after the decisions)

| # | Attack | Status |
|---|---|---|
| A1 | The ring buffer mixes several records, seeks and pauses, so analysis gives a confident blend. | **Adopted.** The whole buffer is uploaded and the service chooses the segment (§3.5). |
| A2 | Octave "agreement" silently changes the warp by 2×. | **Resolved by decision.** It uses the metadata value at most yellow and shows both. My remaining condition: name and warp must use the *same* value (§3.4). |
| A3 | Samplette metadata is largely Essentia/AcousticBrainz output, so it is not independent. | **Adopted.** It can lower confidence but never raise it alone. Relevant to §9. |
| A4 | S-KEY and Essentia errors correlate (fifth, relative). | Open. Only real labels can measure it; green audits give that measurement in the field. |
| A5 | 50 clips can't show a silent-error rate near zero. | **Resolved.** Gate is ≤ 5% with ≥ 30 greens, plus my per-clip regression and a Clopper–Pearson bound in the report. |
| A6 | Alert fatigue. | **Resolved.** Green floor in the gate; rules-based green with a "calibrating" badge (user decision). |
| A7 | R9's queue belongs in the service. | **Resolved.** Service outbox, server cursor, ack. |
| A8 | Duplicate inserts. | **Resolved.** Single inserter lease plus `file_path` dedupe. |
| A9 | "Lossless" is PCM of a lossy YouTube decode, after volume normalization; `playbackRate` ≠ 1 invalidates the results. | Kept. Record the rate; rate ≠ 1.0 makes BPM and key red. |
| A10 | Develop with an unfrozen device; freeze by hand at tag time. | Accepted by the pragmatist. |
| A11 | LOM logic must be a pure module tested with a fake LOM. | Consensus. |
| A12 | Two warp markers computed in the service; fallback path. | Consensus. Fallback order in §3.4. |
| A13 | Downbeat sanity check: spacing mode ∈ {3,4} with share ≥ 0.8. | **Adopted.** Downbeat doubt caps at yellow (decision). |
| A14 | Notifications from a LaunchAgent may not show. | Kept: best effort. Clip color and the review list are the alerts of record. |
| A16 | The library must not live in iCloud; sync only copies out. | Accepted by all. |

---

## 2. Approach

1. **Risk spikes are features, not a phase.** Only two unknowns gate other work:
   - F-LIVE: LOM insert and warp.
   - F-CAP: tabCapture on samplette.io.

   Both start in wave 1. The analysis-stack spike is already done (`spike-deps.md` plus §0). Node for Max lifecycle no longer gates anything, because the service outbox catches up whatever Node does.
2. **Rules-based green, labeled "calibrating", audited 1 in 5** (user decision).
   - Green is allowed from day one, but only through the strict conjunction in §3.4.
   - The device shows a "calibrating" badge until the gate is met on real labels.
   - One random green in five asks the user to confirm.
   - Audit answers are an unbiased sample of greens, so they measure the silent-error rate directly. They are the main path to the "≥ 30 greens" gate (§9.4).
3. **The service is the brain and the ledger.** It owns segmentation, analysis (in a subprocess), fusion, confidence, warp math, the library, the outbox and the labels. The extension and device stay thin.
4. **Contracts are shared examples.** `contracts/` holds JSON Schemas and valid/invalid examples. Python (pydantic) and TS types are hand-written and validated against those examples in both test suites. No codegen toolchain (I conceded this to the pragmatist).
5. **Calibration is a loop.** Labels come from green audits, review resolutions and the optional public sets (§9). They go into committed signal snapshots, then the pure-scorer gate on ubuntu with a per-clip regression diff.

---

## 3. Components and interfaces

### 3.1 Monorepo layout

```
crate-capture/
├── contracts/
│   ├── schemas/{capture-meta,analysis-result,event,ack,review,error}.v1.json
│   └── examples/{valid,invalid}/*.json          # loaded by service + extension + device tests
├── extension/                                    # WXT + TS, MV3; manifest `key` pins the ID
│   ├── entrypoints/
│   │   ├── background.ts        # arm, commands, badge, outbox uploader (chrome.alarms 1 min)
│   │   ├── offscreen/{index.html,main.ts}   # USER_MEDIA, passthrough, worklet, WAV encode, outbox write
│   │   ├── samplette.content.ts # metadata scrape + track-change (YouTube id) events
│   │   └── popup/               # arm, outbox (pending/dead + Download WAV), last results
│   ├── src/{ring.ts, timeline.ts, wav.ts, scrape.ts, outbox.ts, uploader.ts}   # pure, unit-tested
│   ├── public/ring-worklet.js   # ring + dropped-quanta counter
│   └── tests/{unit, e2e (Playwright, --allowlisted-extension-id), fixtures/pages}
├── service/                                      # Python 3.12, uv, FastAPI
│   ├── pyproject.toml, uv.lock                   # essentia==2.1b6.dev1389, beat-this==1.1.0, torch pinned
│   ├── src/crate_capture/
│   │   ├── app.py, config.py, models.py          # pydantic mirrors of contracts
│   │   ├── api/{captures,events,analyze,reviews,health}.py
│   │   ├── store/{db.py, migrations/, library.py, outbox.py}
│   │   ├── jobs/{queue.py, worker_proc.py}       # ONE analysis subprocess, attempts++ before run, max 3
│   │   ├── audio/{io.py, segment.py, cut.py}     # one decode path (soundfile+soxr)
│   │   ├── estimators/{beat_this.py, essentia_rhythm.py, essentia_key.py, skey.py, signals.py}
│   │   ├── scoring/{agree.py, fuse.py, bpm.py, key.py, downbeat.py, naming.py, warp.py}  # pure
│   │   ├── alerts.py, sync.py, cli.py            # cli: serve | fetch-models | golden ...
│   │   └── thresholds.toml                       # all constants + version
│   ├── vendor/skey/                              # MIT code, non-commercial weights, LICENSE + NOTICE
│   ├── models/manifest.toml                      # url (release-asset mirror) + sha256
│   ├── golden/
│   │   ├── labels.csv                            # id, source(user|audit|review|gtzan|giantsteps), bpm, key, downbeat_s?, notes
│   │   ├── snapshots/*.json                      # raw signals per clip, stamped analyzer_version (no audio)
│   │   ├── baseline.json                         # per-clip outputs of last accepted run
│   │   └── synthetic/make_synthetic.py
│   └── tests/
├── device/
│   ├── CrateCapture.amxd                         # dev: unfrozen, loads src/*.js; release: frozen copy
│   ├── src/node/{main.mjs, plan.mjs}             # long-poll/ack, plan ops (pure)
│   ├── src/live/actuator.js                      # v8 (fallback js): execute ops + readback
│   └── test/                                     # node:test on Node 22, FakeLom
├── scripts/{install.sh, uninstall.sh, rollback.sh, launchd/*.plist.tmpl, send_event.py, smoke.sh}
├── docs/{setup.md, confidence.md, calibration-report.md, live-api-notes.md}
└── .github/workflows/{ci.yml, golden.yml, nightly-macos.yml, release.yml}
```

### 3.2 Processes and ports
- The service binds `127.0.0.1:47823`.
- Origin check: if an `Origin` header is present and isn't `chrome-extension://<pinned id>`, the service returns 403. (Pragmatist's simpler variant; robustness pinned it to our ID.)
- Analysis runs in one long-lived subprocess at `nice 10` with `torch.set_num_threads(2)`. Models are loaded once. If the subprocess crashes, it restarts. The job's `attempts` counter is incremented **before** each run; after 3 attempts the job fails and a red clip is still inserted.

### 3.3 API contracts (v1, deltas from round 1)

**POST `/v1/captures`** (multipart): `audio` is the **whole ring buffer** as a WAV (24-bit PCM, native rate). `meta` is `capture-meta.v1`:
```json
{ "schema":"capture-meta.v1", "capture_id":"uuidv7 (idempotency key)", "captured_at":"…",
  "audio": { "sample_rate":48000, "channels":2, "frames":8640000, "sha256":"…",
             "clip_in_frame":7200000, "clip_out_frame":8160000,
             "dropped_quanta":0, "playback_rate":1.0 },
  "timeline": [ {"frame":0,"type":"track","youtube_id":"abc"},
                {"frame":5100000,"type":"track","youtube_id":"def"},
                {"frame":6000000,"type":"seek","video_t":41.2} ],
  "page": { "url":"…","youtube_id":"def","title":"…","artist":"…","year":1972,
            "samplette_key":"D minor"|null,"samplette_bpm":92.0|null,"scrape_warnings":[] },
  "client": {"ext_version":"0.3.0"} }
```
- `202 {capture_id}` is returned only after the WAV and meta are fsynced (decision).
- A repeated id with the same sha returns 200. The same id with a different sha returns 409.
- v1 timeline events: `track` (from the top-frame content script), plus `seek`/`pause` only if F-CAP shows they are readable cheaply. Otherwise the service infers them (§3.5).

**GET `/v1/events?after=<hint>&timeout=25&instance=<uuid>`**: long-poll.
- The server starts from `max(after, server_cursor)`, so a lost client cursor can never replay history.
- Only the lease holder (the latest instance to poll) receives `capture.insert`.
- Events older than `stale_after_s` go to the Inbox (decision).

**POST `/v1/events/{seq}/ack`** `{status: inserted|duplicate|inboxed|failed, readback?, error?}`: advances the server cursor.

**POST `/v1/analyze`**: synchronous for v1 (≤ 30 s, low-priority queue slot). The pragmatist's single path was accepted; an async version is a follow-up if it blocks.

**POST `/v1/reviews`** `{capture_id, source: needs_review|green_audit, bpm_verdict, true_bpm?, key_verdict, true_key?}`: writes to the `labels` table. `crate-capture golden export` turns these rows into `labels.csv` rows.

**GET `/v1/health`**, **GET `/v1/ready`**: liveness; readiness checks models + sha, DB, library, worker, disk.

### 3.4 Confidence (exact rules; constants in `thresholds.toml`)

Notation: `L` = segment seconds with frame RMS > −50 dBFS. `bpm_A` / `bpm_E` = LS-fit BPM from Beat This! beats and from Essentia ticks. `conf_E` = Essentia confidence. `drift` = coefficient of variation of the LS-fit BPM over 8-beat windows. `p` = mean of the windowed S-KEY probabilities; `top1`, `top2`, `margin`, `vote` (share of windows whose argmax is top1). `k_E` = Essentia edma key. `M` = metadata.

`rel` / `relk` relations as in round 1: `same | octave | third | different` and `same | relative | parallel | fifth | other`.

**BPM**
- **Green** iff all of:
  - `L ≥ 30`
  - `rel(bpm_A, bpm_E) = same`
  - `conf_E ≥ 1.5`
  - `drift ≤ 0.02`
  - `playback_rate = 1`
  - `M` absent or `rel(bpm_A, M) = same`
- **Red** iff any of:
  - `rel(bpm_A, bpm_E) ∈ {third, different}` and `M` doesn't `same`-match either estimator
  - `drift > 0.05`
  - `L < 10`
  - `playback_rate ≠ 1`
- **Yellow** otherwise. This includes every `octave` relation between any two sources.

**Value**
- If `M` exists and is `same` or `octave` with `bpm_A`, the value is `M` (decision). Otherwise it is `bpm_A`.
- Candidates always list both octaves when an octave relation exists.
- The **warp uses the chosen value**: beat-0 phase comes from the measured downbeat, and the period is 60/value. The name and the warp therefore always agree. A previous draft (robustness) had label = M but grid = beats; that is not allowed.

**Key**
- **Green** iff all of:
  - `L ≥ 30`
  - `relk(top1, k_E) = same`
  - `margin ≥ 0.08` (placeholder)
  - `vote ≥ 0.6`
  - `M` absent or `relk(top1, M) = same`
- **Red** iff `relk(top1, k_E) = other` and `M` doesn't equal either estimator, or `margin < 0.03`, or `L < 10`.
- **Yellow** otherwise. This includes `relative`, `parallel` and `fifth` regardless of margin (decision).

**Downbeat**
- **Green** iff the mode of downbeat spacing ∈ {3, 4} beats with share ≥ 0.8.
- Otherwise **yellow**, and this caps the **clip** at yellow (decision). The warp anchors on the first beat, and the name gets a `?` on BPM.

**System**
- `ANALYSIS_FAILED` (3 attempts) → red clip named `?? BPM · ?? key !`.
- `dropped_quanta > 0` → yellow.
- `INSERT_FAILED` / `WARP_FAILED` → red (the device reports it).

**Clip level** = worst of BPM, key, downbeat and system. Every result carries reason codes and `thresholds.version`.

**Warp fallback order** (device, decided by the F-LIVE spike):
1. Two markers from the service, with Auto-Warp's pre-placed markers removed first.
2. If that fails, the service re-cuts `clip.wav` to start on the downbeat and only the end marker is used.
3. If that fails, warping is on with Live's own markers, and the clip is forced red with `WARP_FAILED`.

The exact user region stays the default clip boundary (§8, D2).

**Gate (`golden.yml`, ubuntu, pure scorer on committed snapshots)**
1. Every snapshot's `analyzer_version` equals the pinned versions; otherwise fail with "regenerate snapshots".
2. **Per-clip regression:** no clip may newly become wrong-and-green compared with `baseline.json`.
3. Silent-error rate ≤ 5% **once there are ≥ 30 greens on user-sourced labels** (charter). Until then, the gate is 0 wrong-but-green on synthetic fixtures, and the device shows "calibrating".
4. Green fraction ≥ 0.3 on user-sourced labels, once ≥ 30 exist.
5. Report: accuracy (strict and octave-tolerant BPM; exact and MIREX key), false-alarm rate, Clopper–Pearson 95% upper bound on the silent-error rate. Results are broken down by label source: user, audit, review, gtzan, giantsteps. Only user/audit/review labels count toward "verified".

### 3.5 Segment selection (service)

From the whole-buffer WAV and the timeline:
1. Cut at every `track` event. Keep the span with the same YouTube id that contains `[in, out]`.
2. Cut at silence gaps of ≥ 1.5 s (RMS < −50 dBFS), which catches pauses.
3. Cut at reported `seek` events, when present.
4. If no seek events are reported, detect phase jumps: a beat whose LS residual exceeds 25% of the period splits the span.
5. Analyze the longest resulting contiguous span that contains `[in, out]`, capped at 120 s and centred on the clip.
6. An empty timeline adds reason `TIMELINE_MISSING`, which caps the clip at yellow.

The whole buffer is kept, so a better segmenter can re-analyze old captures later.

---

## 4. Feature breakdown (revised)

| F | Name | Depends | Acceptance (testable) |
|---|---|---|---|
| **F0** ∥ | Skeleton + base CI (ubuntu; uv/npm/model caches; Node 22 job for device) | — | PR CI under 6 min; no macOS on PRs. |
| **F1** | Contracts + examples + hand-written py/ts types | F0 | All valid examples parse in py and ts; invalid ones are rejected in both. |
| **F-LIVE** ∥ | LOM spike + actuator (v8 vs js; `add_warp_marker` form; deferred warping; Auto-Warp markers removed via `remove_warp_marker`; readback; `file_path` dedupe; self-test) | — | Click WAV with its downbeat at 0.512 s lands warped and stays in sync for 8 bars at 80 and 120 BPM. A second insert of the same path reports `duplicate`. Findings go in `docs/live-api-notes.md`. |
| **F-CAP** ∥ | Capture core spike → feature (offscreen `USER_MEDIA`, passthrough, ring 180 s, dropped-quanta counter, LNA check, Samplette SPA survival; whether seek/pause/rate are readable from the top frame or require a frame script) | — | Playwright: 440 Hz tone, FFT peak within ±1 Hz; capture survives 3 next-sample clicks; doc answers the timeline question. |
| **F2** | Service core: ingest (fsync before 202, sha, 409), library, SQLite, health/ready | F1 | Kill -9 mid-upload leaves no row and the tmp file is swept; duplicate id returns 200; different sha returns 409. |
| **F3** | Outbox + long-poll + server cursor + lease + stale → Inbox | F2 | Lost client cursor (`after=0`) replays nothing that was already acked. Two instances: only the latest gets inserts. Five events while down arrive in order. |
| **F4** ∥ | Estimators (LS-fit BPM both sides, drift, downbeat spacing, windowed S-KEY + vote, Essentia key; model fetch with sha) | F0 | LS BPM within 0.1% on synthetic 70/92/128/140/171/174. Peak RSS < 2.5 GB on 180 s. Warm time < 10 s. Works with the network blocked. |
| **F5** ∥ | Scoring (pure): §3.4 rules, value rule, naming, warp math | F1 | One table test per rule branch. Property tests: `L < 30` ⇒ never green; octave/relative ⇒ never green; metadata never flips yellow to green; name BPM == warp BPM. |
| **F6** | Segment selection (§3.5) | F4 | Synthetic buffer of song A then song B with in/out in B: analysis uses only B. A seek splice is detected by the residual rule. Empty timeline gives `TIMELINE_MISSING`. |
| **F7** | Analysis job: subprocess, attempts-before-run, clip cut, `capture.insert` event | F2, F3, F4, F5, F6 | Kill the worker mid-job: one result. Poison file: red insert after 3 attempts. p95 ingest-to-event < 10 s for a 180 s buffer. |
| **F8** | Extension marking + WAV + IndexedDB outbox (`unlimitedStorage`), SW-owned retry via alarms, dead-letter with Download WAV | F-CAP, F1 | WAV length ±50 ms. Service down 10 min: in-order delivery afterwards. Chrome restart with pending captures: delivered later. Same id never yields two captures. |
| **F9** | Samplette scraper + track-change events | F1 | 5 saved page fixtures parse; missing fields produce warnings, never throws. |
| **F10** | Device brain: long-poll, plan ops, ack after readback, status dot | F1, F-LIVE | node:test with FakeLom: replay → `duplicate`; ack only after readback. |
| **F11** | Device UI: Needs review, Inbox, **green audit prompt (1 in 5)**, "calibrating" badge, Analyze-in-Live, Apply | F10, F3, F7 | An audit answer posts `/v1/reviews` with `source=green_audit`. Audit rate within 20% ± 5% over 200 simulated greens. Badge stays until `/v1/health` reports `verified=true`. |
| **F12** | Golden harness: snapshot, evaluate, gate, report, label export; optional public-set importers (GTZAN-Rhythm/Key, GiantSteps) behind a flag | F4, F5 | The gate fails on an injected wrong-green, on all-red, and on a version mismatch. Report broken down by label source. |
| **F13** | Alerts (osascript, best effort, coalesced) | F7 | Yellow/red produce one notification; failures are recorded on the capture. |
| **F14** | Install / uninstall / rollback (release dir + `current` symlink; manual `rollback.sh`); launchd | F2 | Fresh install reaches `/ready` within 30 s; `kickstart -k` survives; rollback in under 1 min. |
| **F15** | Sync folder (R6) | F2 | 20 captures while offline sync later; checksums match; no latency impact. |
| **F16** | E2E + chaos (3 scenarios) + release workflow | F7, F8, F10 | Each capture reaches exactly one terminal state. A tag produces a release with artifacts. |

Waves:
- W1: F0, F-LIVE, F-CAP, F4, F5
- W2: F1, F2, F6, F9, F10
- W3: F3, F7, F8, F12
- W4: F11, F13, F14, F15, F16

---

## 5. Delivery and rollout
- **Slice 1:** F-LIVE + F2/F3 + `send_event.py`. A WAV becomes a warped track (M1).
- **Slice 2:** capture into the library with the analysis stub. The stub returns red with reason `ANALYZER_UNAVAILABLE`.
- **Slice 3:** real analysis with rules-based green, the "calibrating" badge and green audits on. This is the user's chosen behavior.
- **Slice 4:** analyze-in-Live, sync, the review loop, and the optional public-set report.
- **Deploy and rollback:** release dirs plus a `current` symlink; `launchctl kickstart -k`; `rollback.sh` re-points the symlink. Migrations are additive only. The extension loads from a stable symlinked path (the `key` keeps the ID). The device keeps the previous `.amxd`.
- **CI:**
  - `ci.yml` on ubuntu for PRs.
  - `golden.yml` on ubuntu: the pure scorer on snapshots, on PRs that touch `scoring/`, `thresholds.toml` or `golden/`.
  - `nightly-macos.yml` runs install + estimator smoke on arm64.
  - `release.yml` runs on `v*` tags.
  - No self-hosted runner (decision).

---

## 6. Risks
| Risk | Containment |
|---|---|
| LOM warp quirks | F-LIVE first; 3-step fallback; readback-verified ack. |
| Silent errors above 5% (correlated estimators) | Strict green conjunction; green audits measure it in the field; per-clip regression gate. |
| Polluted analysis window | Whole buffer + timeline + segment selection + `TIMELINE_MISSING`. |
| Memory beside Live | Windowed S-KEY; subprocess at nice 10 with 2 threads. Measure dropouts with Live playing (manual acceptance in F7). |
| **R-TOS:** Samplette ToS §6 bans recording audio, bots and metadata scraping | The tool is user-initiated, personal and one capture at a time. No crawling, no automation of Samplette, no dataset harvesting (§9). The user should know the ToS literally prohibits recording; it's their call (leader to surface). |
| Dependency rot (py3.12, essentia dev1389) | Lock file, vendored S-KEY, nightly macOS install. |
| Model host loss | Mirrored release asset with sha. |
| Licenses (AGPL, non-commercial weights) | Personal use only. Revisit before v2 cloud or distribution. |

---

## 7. Open questions (remaining)
1. **D2.** Clip boundary: keep the exact user region and anchor beat 0 via a marker (my pick), or trim to the downbeat (pragmatist/robustness)? Trimming discards up to a bar, and it does so on an unreliable signal whenever the downbeat is yellow. I propose trimming as fallback step 2 only.
2. Public datasets (§9): may we download GTZAN (≈ 1.2 GB) and GiantSteps Key/Tempo (≈ 1–2 GB) locally to calibrate thresholds as *secondary* evidence? This needs the user's yes, because downloads require permission.
3. Audit UX: is BPM confirmed by ear against the metronome ("on grid? yes/no") and key by a drone/chord button in the device? That's a taste call for the user.

---

## 8. Changed after critique

**Changed**
- **S-KEY weights are non-commercial**, not MIT (E10). The torch lock isn't forced (E9). Both came from spike-deps.
- **Red-by-default → rules-based green + "calibrating" badge + 1-in-5 green audit** (user decision). The pragmatist and robustness both argued alert fatigue (their S6/§3). I agree the open-ended all-yellow period was a real cost.
- **Upload the whole ring buffer + timeline; segment in the service** (robustness S2, pragmatist §3). Without it, a lost frame script meant lost data.
- **Durable IndexedDB outbox, SW-owned retries, dead-letter Download WAV** (robustness S1, pragmatist). My in-memory queue limited to 3 could lose captures on a Chrome restart.
- **Transport is long-poll** (decision). I added the server cursor (`max(after, server_cursor)`), the latest-poller lease and stale → Inbox. These are my critique's fixes and are now in the decision log.
- **No self-hosted runner; gate on committed signal snapshots on ubuntu** (pragmatist, robustness S3). I kept the per-clip regression and the Clopper–Pearson report. I added the `analyzer_version` check (robustness).
- **Gate aligned to the charter:** ≤ 5% with ≥ 30 greens (my `ser_max = 0` is dropped), plus a 0.3 green floor.
- **Downbeat doubt caps the clip at yellow** (robustness S4, decision). Round 1 had it only add a reason.
- **Octave + metadata:** the value is the metadata, at most yellow (decision). I added the invariant that the name BPM equals the warp BPM.
- **Analysis in a subprocess with attempts-before-run** (robustness P4, decision).
- **Spikes S3 and S4 removed as gates** (pragmatist): S3 is done, and S4 is moot with the outbox. S1 and S2 are now wave-1 features F-LIVE and F-CAP.
- **Codegen dropped** in favour of shared examples (pragmatist).
- **`ytframe` content script deferred.** F-CAP decides whether it's needed; the service infers seeks from beat-phase residuals meanwhile.
- **`clear_warp_markers` doesn't exist** (robustness P8). The plan uses `remove_warp_marker` per marker.

**Rejected or kept**
- **Downbeat-trimmed `clip.wav` as the default** (pragmatist adopted it from robustness). I keep the exact user region as default and use trimming only as fallback step 2. Trimming destroys user-chosen audio on a signal that is often unreliable (spike-deps: downbeats on every beat with static harmony). This is a leader/user decision (D2).
- **Robustness's ops extras** (auto-rollback, reindex, replay, doctor with 10+ checks, ping/pong lease) stay deferred to follow-ups. I kept a manual `rollback.sh` and the release-dir symlink, which robustness P9 justified: never run the service from a working tree agents mutate.
- **Async `/analyze`** deferred. The synchronous single path is enough for one user; I revisit only if F11 measures blocking.

---

## 9. "Can't we just cycle through Samplette clips with their Discogs info and use that as training/calibration data?"

**Short answer: no, not as ground truth.** Four reasons, then what to do instead.

### 9.1 Label quality: mostly circular
- **Discogs has no BPM or key fields.** Its release and track schema is title, position, duration, credits [V: API client models; no official field exists]. So Samplette's key and tempo don't come from Discogs.
- Samplette's ToS §9 names Discogs and AcousticBrainz (both CC0) as its data sources [V]. That leaves **AcousticBrainz**, whose `tonal.key_key` and `rhythm.bpm` are **outputs of Essentia's music extractor** [V: AcousticBrainz download docs point to the Essentia extractor].
  - They come from an older Essentia version (2015–2022).
  - They were computed on whatever file a volunteer had, matched by MusicBrainz ID. That may be a different master, a remaster, or an edit from the YouTube upload.
- Scoring our system against them measures **Essentia against old Essentia**, which is exactly our second estimator. It would inflate agreement and hide the correlated errors (A3/A4) that the gate exists to catch.
- Known Essentia failure modes would be baked into the "truth": octave errors (e.g. histogram-quantized 172 vs 174) and relative/fifth key confusions.
- AcousticBrainz stopped collecting in 2022, so nothing newer exists.

### 9.2 Coverage: probably low [U]
- Samplette surfaces obscure records (soul/funk/jazz 45s, library music). AcousticBrainz only covers recordings that have a MusicBrainz ID *and* were submitted by a user.
- I can't measure the share of Samplette pages showing key and tempo without logging in and crawling, which §9.3 rules out.
- My expectation: a minority of pages, skewed toward well-known records. That's a biased sample of exactly the easy cases.
- Cheap way to measure: the scraper already records `samplette_key`/`samplette_bpm` presence on every capture. After about 50 real captures, `GET /v1/stats` reports the fraction. No crawling needed.

### 9.3 ToS and automation: prohibited
- Samplette ToS §6 explicitly bans:
  - "bots, webdrivers, or other automated means"
  - scraping "metadata, links, content, or text"
  - recording or stream-ripping audio [V]
- §7 allows suspension or termination; §6A mentions rate limiting and abuse prevention.
- An agent cycling through clips to harvest audio and metadata would risk the user's paid account, and it is the opposite of the personal, one-at-a-time use the tool already relies on.
- YouTube's ToS adds a second layer for bulk audio capture.
- **Recommendation:** don't build it.

### 9.4 What to do instead (ranked)

**1. Green audits + review resolutions** (already decided, F11)
- Audits are a *random* sample of greens, and the silent-error rate is a property of greens. So audited greens directly estimate it, with no circularity and in the true domain.
- At 1 in 5: 30 audited greens ≈ 150 green captures, roughly a few weeks of normal digging.
- Review resolutions (yellow/red) feed the false-alarm rate and threshold tuning.
- Effort is a few seconds per prompt. No separate labeling session is needed for the gate, although a 1-hour session would get there faster.

**2. Public human-labeled sets as secondary evidence** (needs the user's OK to download; audio stays local and never enters git; only signal snapshots are committed). These are for estimator sanity and initial threshold placement, **never counted toward "verified"**.

| Set | Labels | Size | License | Fit / caveats |
|---|---|---|---|---|
| **GTZAN** + GTZAN-Rhythm (tempo/beats/downbeats, Marchand & Peeters) + GTZAN-Key (830 tracks, global key) | tempo, beats, downbeats, key | 1000 × 30 s, ≈ 1.2 GB [U size] | Audio: unclear copyright, research use; annotations open [U exact license] | **The best beat/tempo test:** Beat This! held GTZAN out of training [V paper]. Genres include blues/jazz/disco/reggae/hip-hop, closer to Samplette than EDM. Known dataset faults (duplicates, mislabels). Clips are exactly 30 s, so they sit on the charter's `L ≥ 30` boundary; measure `L` on active audio (≈ 29.9 s fails). Evaluate with a `min_len` override flag, reported separately. |
| **GiantSteps Key** (604) / GiantSteps+ Key (600) | global key, human | 2-min Beatport previews; GiantSteps+ ≈ 857 MB [V] | Annotations CC BY-SA 4.0 [V]; audio fetched from Beatport previews | Human key labels; EDM domain mismatch. Good for S-KEY margin and vote-threshold placement. |
| **GiantSteps Tempo** (664) | tempo (corrected by Schreiber & Müller) | 2-min previews, ≈ 1 GB [U] | CC BY-SA annotations [U] | EDM, steady tempo: an easy case. Useful for octave behaviour only. |
| **Ballroom** (698 × 30 s) | tempo, beats, downbeats | ≈ 1–1.5 GB [U] | research use [U] | **Contaminated:** in Beat This! training data [V paper]. Use only to test Essentia, or skip. |
| Harmonix Set | beats/downbeats; audio via YouTube links | annotations only | — | Contaminated (Beat This! training) and needs YouTube audio. Skip. |

**3. A one-hour labeling session on the user's own captures** (`crate-capture golden label`: loop the clip, tap tempo, pick a key with a drone). This is the fastest route to "verified" if the user wants it sooner than audits provide.

**Bottom line for the user:**
- Samplette's tempo and key are a useful *hint* in the app, which is how the design already uses them (they can lower confidence, never raise it).
- They aren't ground truth, because they're mostly the same algorithm we already run.
- Harvesting them at scale is against Samplette's terms.
- Calibration comes for free from the 1-in-5 green audits while the user digs normally. Optionally, it gets a head start from GTZAN/GiantSteps if the user approves about 2–3 GB of downloads.
