# Draft: skeptic / red team

Author lens: attack the approved design's assumptions, measure what can be measured now, then propose the design I'd actually bet on. Nothing here contradicts the decision log. Where I disagree with the design doc or charter wording I say so explicitly and say why.

Legend: **[V]** verified in this session (command run or doc read), **[U]** unverified, must be proven in a spike before dependent work starts.

---

## 0. Evidence gathered (read this first)

I installed the analysis stack in a scratch venv (uv 0.14, CPython 3.12.16, arm64, macOS 26) and ran it on a 3-min synthetic 92 BPM D-minor click+pad file and on S-KEY's own test file (Chopin nocturne in E-flat major). Findings that change the design:

| # | Finding | Evidence | Consequence |
|---|---|---|---|
| E1 | **`pip install skey` installs the wrong package.** PyPI `skey` 0.2 is an unrelated "SecureKey test" package. Deezer S-KEY is not on PyPI ("will be made into a PyPI package soon"). | [V] PyPI JSON; deezer/skey README | Install from git at a pinned SHA, or vendor (MIT, ~4 py files + 765 KB `skey.pt`). I recommend **vendor**. |
| E2 | S-KEY's public `detect_key()` returns only the argmax string. Internally the model outputs a **24-way probability vector** (sums to 1.0). | [V] read `key_detection.py`; ran internals: nocturne → `D# Major 0.268, C minor 0.182, F minor 0.152` (correct, label map OK) | Margin is available, but only by calling internals. Probabilities are **diffuse** (top-1 = 0.27 on a clean, correct piano piece), so "small margin" thresholds cannot be guessed; they must be calibrated. |
| E3 | **S-KEY peak RAM ≈ 5 GB on a 3-min clip** (CQT over the whole file). Beat This! ≈ 0.8 GB, Essentia ≈ 0.5 GB. | [V] `getrusage` per stage | Running beside Ableton, unwindowed S-KEY is unacceptable. Windowed (20 s window, 10 s hop) peaks at 1.8 GB for the whole process and takes about 1 s. |
| E4 | **Windowing changes S-KEY's answer** on short material. Nocturne (~32 s): full file gives D# Major (correct), 20 s windows give F minor (wrong). | [V] | Window length is a tuned parameter. Per-window vote share is a free stability signal for confidence. |
| E5 | **BPM from median inter-beat interval is biased by frame quantization.** Beat This! frames are 20 ms. On 92 BPM: median IBI gives **90.91** (−1.2%), mean IBI 91.99, least-squares fit of beat index vs time gives **91.999**. | [V] | Compute BPM by LS fit (or per-segment LS), never median IBI. The design's 2% "agree" tolerance would have hidden this bias. |
| E6 | Synthetic fixtures do not exercise the models. On the D-minor pad, S-KEY says **A minor** (Essentia edma/temperley/bgate all say D minor). On clicks, Beat This! marks **every beat as a downbeat** (276/276). | [V] | Synthetic audio only proves plumbing. It cannot back any accuracy or calibration claim, so don't let CI pretend it does. |
| E7 | Latency (CPU, warm models, 3-min file): Beat This! final0 ≈ 2.7–3.0 s, S-KEY windowed ≈ 1 s, Essentia rhythm+key ≈ 1.5 s. Cold model load ≈ 5 s. | [V] | ≈ 6 s warm end-to-end is fine. Models must be loaded once at service start, never per request. |
| E8 | Beat This! downloads its checkpoint at first use from `cloud.cp.jku.at` via `torch.hub` (final0 = 81 MB, small0 = 8.5 MB). | [V] | First capture would hang on a network fetch, and offline it fails. Pre-fetch with sha256 at install, and cache it in CI. |
| E9 | **Essentia ≥ dev1438 ships cp314 wheels only.** The last cp312 arm64 wheel is `2.1b6.dev1389` (macosx_15_0_arm64; manylinux x86_64 also exists). S-KEY pins `torch ~2.7`, which has no cp314 wheels. | [V] PyPI release files | Lock to Python 3.12 + `essentia==2.1b6.dev1389` + `torch==2.7.*`. This is a dead end that will need a migration (to 3.14 + newer torch) within a year. The whole venv is 574 MB. |
| E10 | Essentia is AGPL-3.0; Beat This! and S-KEY are MIT. | [V] repo licenses | Personal use of a private repo triggers no obligation. Distributing the service (or opening the repo) would put it under AGPL. Keep Essentia behind one module boundary so it can be dropped. |
| E11 | Live 12.4.16 bundles **Max 9.1.5** with both `v8.mxo` and legacy `js.mxo`, plus Node for Max with **Node v22.18.0** (universal binary). User's shell Node is 24. | [V] filesystem | Device Node code must target Node 22. Node 22 has global `WebSocket` and `fetch`, so the device needs **zero `node_modules`** and the "freeze node_modules" problem disappears. |
| E12 | LOM `ClipSlot.create_audio_clip(path)`: absolute path; errors on non-audio or frozen tracks. `Clip.add_warp_marker` takes a **dict** `{beat_time, sample_time}`, with `sample_time` in **seconds** in the sample file; `warping` is set **deferred** internally. | [V] Cycling '74 LOM docs | How to pass a dict through `LiveAPI.call` from JS is unsettled on the forums (array vs bare, stringified dict) [U]. Setting `warping=1` and then immediately adding markers may race [U]. Both are spike S1. |
| E13 | tabCapture: the stream id is **single-use and expires within seconds**. Capture **mutes** the tab (re-play via AudioContext). Capture **persists across navigations** within the tab and ends when the tab closes. A stream id from the SW is usable in the offscreen doc. Docs require "user invokes the extension" and say nothing about `commands` counting. `--allowlisted-extension-id=<id>` bypasses the gesture for automated tests. | [V] Chrome tabCapture docs | Arm by **action click** (as the design says), not by hotkey. Hotkeys only mark in/out. CI can e2e-test capture with the allowlist flag. |
| E14 | Offscreen docs: one per extension. `AUDIO_PLAYBACK` reason **auto-closes after 30 s of silence**; other reasons have no lifetime limit. Only `chrome.runtime` is available inside. | [V] offscreen docs | Use reason `USER_MEDIA` only. Never include `AUDIO_PLAYBACK`, or pausing YouTube for 30 s silently kills the ring buffer. |
| E15 | `chrome.commands`: max 4 suggested shortcuts. `global: true` works when Chrome is **not focused** but only for `Ctrl+Shift+[0-9]`. | [V] commands docs | A global in/out hotkey lets the user mark while Ableton is in front. |
| E16 | Chrome 142 Local Network Access prompts: per a Chrome team forum answer, extensions with matching host permissions are unaffected. | [U] forum, not docs | Spike S2 confirms that the offscreen doc's `fetch('http://127.0.0.1:…')` works with no prompt. |
| E17 | GitHub Actions on private repos: macOS minutes bill at **10×**; the free plan's included compute is small. Self-hosted runners are currently free (a 2026 charge was announced, then postponed). | [V] GitHub docs/changelog | Run everything on `ubuntu-latest`; macOS only on tag or weekly. The golden-set gate may belong on a self-hosted runner on the user's Mac (see Q3). |
| E18 | Samplette preconnects to `www.youtube.com`, so it almost certainly uses the YouTube iframe player. It is a paid product (Paddle). | [V] page HTML | DOM scraping is fragile and partly behind login. A content script inside the YouTube embed frame can read `<video>` state (see A3) [U]. |

---

## 1. Attacks on the approved design (what breaks)

**A1. "Analysis reads the whole ring buffer" is wrong for how people dig.** Samplette users skip between samples and scrub within a video. A 3-min ring buffer will contain audio from 2–4 different records, seeks, pauses (silence) and possibly a changed playback rate. Run Beat This! and S-KEY across that and you get a confident blend of several songs, which is exactly the silent error R1 exists to prevent. **Fix:** the extension keeps a *timeline map* (buffer sample index ↔ YouTube video id, video time, playbackRate, seek/pause events), and the analysis window is the **longest contiguous, same-video, rate-1.0 segment that contains [in, out]**, capped at 120 s. Fewer than 30 s contiguous means yellow with reason `short_audio`.

**A2. The fusion rule silently changes the warp by 2× on the strength of Discogs metadata.** The rule counts "×2/÷2" as agreement and then "use Samplette value". If audio says 85 and metadata says 170, the clip is warped at 170, which halves its playback speed against the grid. Octave choice is the error that matters most for warping, and the rule launders it into green. **Fix:** an octave relation between any two BPM sources is **at best yellow**. The clip shows both candidates ("85 BPM (170?)"), and the device offers a one-click "×2 / ÷2" fix.

**A3. Metadata is not independent evidence for calibration.** AcousticBrainz/Discogs key and tempo are themselves often algorithmic estimates (AcousticBrainz values *are* Essentia output). Agreement between Essentia and AcousticBrainz is close to agreement of Essentia with itself. **Fix:** treat metadata as a weak prior that can only *lower* confidence when it disagrees, never *raise* it to green alone. Don't use metadata as golden labels.

**A4. S-KEY vs Essentia agreement is weaker than it looks.** Both are chroma/CQT-based, so their errors correlate (fifth, relative, parallel confusions). Agreement cuts silent errors but does not bring them to "~0". Only measurement on real labeled audio can say by how much.

**A5. A golden set of ~50 cannot support "silent-error rate ~0".** If 35 of 50 clips come out green and none are wrong, the 95% upper bound on the true silent-error rate is still about 3/35 ≈ **8.6%** (rule of three). To claim ≤ 2% you need about 150 green clips with zero errors. Fitting four or five thresholds on 50 clips also overfits. **Fix (minimum viable calibration), §3.4:** (a) rule-based green that requires *independent agreement* plus at most one tuned threshold per dimension; (b) a CI gate built on **per-clip regression** (no clip that was right-and-green may become wrong-and-green; no new wrong-green clips), which is meaningful at any n; (c) report the Clopper–Pearson upper bound honestly instead of a point estimate; (d) grow labels for free from the review loop plus **random green audits** in normal use.

**A6. Alert fatigue defeats R1 too.** "Start strict" can push 70% of captures to yellow, and the user learns to ignore the color. **Fix:** gate a *green-coverage floor* (for example ≥ 40% of the golden set green) alongside the silent-error gate, and track the false-alarm rate.

**A7. R9 puts the queue in the wrong place.** "Device queues events while Node for Max is down": a device whose Node process isn't running can't queue anything. **Fix:** the service keeps a durable **SQLite outbox** with monotonic `seq`. The device connects with `after=<last_acked_seq>` and replays. Insert is idempotent: before inserting, the device scans for an existing clip with the same `file_path`.

**A8. Inserting twice.** If the device sits in the set twice, or Live reconnects mid-insert, captures get duplicated. **Fix:** the service grants a single *inserter lease* (latest connection with `role=inserter` wins and the older one is told `lease_lost`), and the `file_path` dedupe above.

**A9. The "lossless WAV" wording.** It is PCM of YouTube's lossy Opus/AAC decode, taken after the YouTube player's volume and loudness normalization. It's fine for sampling, but don't promise more. Also record `playbackRate`, because any rate other than 1.0 invalidates BPM and key.

**A10. Frozen `.amxd` as the development format.** Freezing is a manual click in the Max editor and can't run in CI. A frozen binary blob also can't be diffed or reviewed. **Fix:** in development the device is an *unfrozen* `.amxd` that loads `device/dist/*.js` from the repo (v8 `autowatch`). The release artifact is frozen by hand at tag time (a checklist step). With zero `node_modules` (E11) freezing is trivial.

**A11. Live API logic can't be tested in CI.** **Fix:** put all LOM sequencing in a pure JS module (`device/src/insert-plan.js`) that takes an injected `LiveApi` interface. Test it under Node 22 with a fake LOM that records calls and models the deferred-warping behavior found in S1. The v8 glue file stays under about 80 lines.

**A12. Warp-marker quirks.** The service computes warp markers (pure Python, testable) and sends them. The device only applies them. Use **two markers**: (beat 0, t_downbeat) and (beat 4·N, t_downbeat + 4·N·60/bpm), with N the largest whole bar count inside the clip. Two markers fix the tempo exactly without relying on Live's auto-warp. If `add_warp_marker` fails at runtime, fall back to: service writes the clip WAV **trimmed to start at the downbeat**, device sets warping on and lets Live auto-warp, and the clip is forced yellow (`warp_fallback`).

**A13. Downbeats are the least reliable output.** E6 shows Beat This! calling every beat a downbeat on clicks. **Fix:** downbeat sanity is a confidence input: the spacing of downbeats in beats must be consistently 3 or 4 (mode share ≥ 0.8), otherwise downbeat goes yellow and the device places beat 0 at the first beat instead.

**A14. Notifications from a LaunchAgent** via `osascript display notification` show as "Script Editor" and need permission. Delivery from a background agent on macOS 26 is [U]. **Fix:** notifications are best effort. The device's "Needs review" list and the clip color are the alerts of record. Spike S3 checks `terminal-notifier` against `osascript`.

**A15. CI cost (E17).** A macOS matrix on every push to a private repo eats the free quota in days. See §4.

**A16. Library path immutability.** Live references the WAV in place. If the cloud-sync step moves or renames files, or iCloud "Optimize Storage" evicts them, the set breaks. **Fix:** the library is append-only under `~/Music/CrateCapture/library/YYYY/MM/<capture_id>/`. Sync *copies* out to the sync folder and never syncs in. The library must not live inside iCloud Drive.

---

## 2. Approach (what I'd bet on)

1. **Spike before swarm.** Four 1-day spikes (S1 LOM insert+warp in Live, S2 tabCapture on samplette.io, S3 analysis stack + notifications, S4 Node for Max lifecycle) gate the features that depend on them. Contracts, analysis core and the CI skeleton start in parallel with the spikes, because none depend on them.
2. **Red by default, earn green.** The vertical slice ships with an analyzer stub that returns *red* for everything. The pipeline is useful and R1-safe from day one, and each estimator only earns the right to say green once the golden gate passes.
3. **The service is the brain and the ledger.** The extension and the device are thin. The service owns segmentation, analysis, fusion, confidence, warp-marker math, file layout, the durable outbox and the labels database. Everything that can be wrong is Python and unit-testable.
4. **Contracts are code.** JSON Schemas in `contracts/` generate pydantic models and TS types. Shared fixtures are validated by every package's tests.
5. **Calibration is a loop, not a one-off.** Golden set → per-clip baseline → regression gate. The review UI and random green audits keep adding labels.

---

## 3. Components and interfaces

### 3.1 Monorepo layout

```
crate-capture/
├── contracts/                      # single source of truth for messages
│   ├── schemas/
│   │   ├── capture-meta.v1.json    # extension → service (multipart "meta")
│   │   ├── analysis-result.v1.json # service internal + /analyze response
│   │   ├── event.v1.json           # service → device (WS)
│   │   ├── device-msg.v1.json      # device → service (WS)
│   │   └── review.v1.json          # device → service (labels)
│   ├── fixtures/                   # valid + invalid example messages
│   └── gen/                        # generated: ts/*.d.ts, py/models.py (committed, CI checks freshness)
├── extension/                      # WXT + TypeScript, MV3
│   ├── wxt.config.ts
│   ├── entrypoints/
│   │   ├── background.ts           # SW: arm/disarm, commands, badge, offscreen lifecycle
│   │   ├── offscreen/index.html+main.ts  # getUserMedia(tab), AudioContext passthrough, worklet, upload
│   │   ├── samplette.content.ts    # top frame: metadata scrape, SPA track-change detection
│   │   ├── ytframe.content.ts      # youtube.com/embed frame (all_frames): <video> timeline events
│   │   └── popup/                  # arm button, status, last result
│   ├── src/
│   │   ├── ring-buffer.ts          # chunked Float32 ring, pure
│   │   ├── timeline.ts             # sample-index ↔ video-time map, segment selection, pure
│   │   ├── wav.ts                  # PCM16/24 encoder, pure
│   │   ├── scrape.ts               # DOM → CaptureMeta.page, pure (fed fixture HTML)
│   │   └── recorder.worklet.ts     # AudioWorkletProcessor posting 128-frame blocks
│   └── test/                       # vitest units; playwright e2e (test-tone page, mock service)
├── service/                        # Python 3.12, uv, FastAPI
│   ├── pyproject.toml / uv.lock    # pins: essentia==2.1b6.dev1389, torch==2.7.*, beat-this==1.1.0
│   ├── crate_capture/
│   │   ├── app.py                  # FastAPI factory, lifespan: warm models
│   │   ├── api/{captures,analyze,events,reviews,health}.py
│   │   ├── store/{db.py,outbox.py,library.py}     # SQLite (WAL), file layout
│   │   ├── analysis/
│   │   │   ├── segment.py          # choose analysis window from timeline
│   │   │   ├── tempo_beatthis.py   # beats/downbeats, LS-fit BPM, stability stats
│   │   │   ├── tempo_essentia.py   # RhythmExtractor2013 (AGPL boundary)
│   │   │   ├── key_skey.py         # vendored S-KEY, windowed probs
│   │   │   ├── key_essentia.py     # KeyExtractor edma (AGPL boundary)
│   │   │   ├── fusion.py           # metadata prior + estimator agreement → candidates
│   │   │   ├── confidence.py       # pure, table-driven, thresholds from config
│   │   │   └── warp.py             # warp markers from beats/downbeat/in-out
│   │   ├── notify.py               # terminal-notifier / osascript / ntfy, best-effort
│   │   ├── sync.py                 # copy-out to sync folder, retry queue
│   │   └── config.py               # thresholds.toml, paths, port
│   ├── vendor/skey/                # MIT, pinned SHA 80d9590, LICENSE kept
│   ├── models/MANIFEST.toml        # url + sha256 for beat_this final0.ckpt
│   ├── thresholds.toml             # the ONLY place confidence constants live
│   └── tests/
├── golden/
│   ├── manifest.csv                # id, file, bpm, bpm_ok_octaves, key, key_ok_relative, downbeat_s, notes, labeler
│   ├── audio/  (git-ignored, or LFS; see Q3)
│   ├── baseline.json               # per-clip outputs of last accepted run
│   └── run.py                      # eval + gate + report (markdown + JSON)
├── device/
│   ├── CrateCapture.amxd           # dev: unfrozen, loads dist/*.js
│   ├── src/
│   │   ├── insert-plan.js          # pure: event → ordered LOM ops
│   │   ├── apply.js                # executes ops against injected LiveApi, dedupe
│   │   ├── analyze-clip.js         # detail_clip observer logic, pure
│   │   ├── lom-v8.js               # glue: v8 object, real LiveAPI, deferlow scheduling
│   │   └── n4m-client.js           # node.script: WS with cursor, POST /analyze (Node 22 built-ins only)
│   ├── test/                       # node:test under Node 22 with FakeLom
│   └── build.mjs                   # copies src → dist (no bundler needed unless v8 require fails, S4)
├── ops/
│   ├── launchd/com.crate-capture.service.plist.tmpl
│   ├── install.sh / uninstall.sh / doctor.sh
│   └── release.sh                  # tag → release dir → symlink swap
├── docs/{setup.md, troubleshooting.md, calibration-report.md, spikes/S1..S4.md}
└── .github/workflows/{ci.yml, golden.yml, release.yml}
```

### 3.2 Ports and processes
- Service: `127.0.0.1:47823` (configurable). It binds loopback only and accepts no other origins: the CORS allowlist is `chrome-extension://<pinned id>` (pin the id with a `key` in the manifest so it is stable for unpacked loads) [U, S2].
- Device: one `node.script` (WS client) and one `v8` (LOM). Messages between them are plain Max messages carrying a JSON string.

### 3.3 API contracts (v1)

**POST `/v1/captures`** (multipart): `audio` = WAV of the *analysis segment* (PCM 24-bit, native rate, usually 48 kHz, stereo), and `meta` = `capture-meta.v1`:
```json
{ "schema": "capture-meta.v1",
  "capture_id": "01J…(uuidv7, generated by extension; idempotency key)",
  "captured_at": "2026-12-20T22:59:00Z",
  "page": { "url": "...", "youtube_id": "abc123", "title": "...", "artist": "...", "year": 1972,
            "samplette_key": "D minor" | null, "samplette_bpm": 92.0 | null, "scrape_version": 3,
            "scrape_warnings": ["artist_not_found"] },
  "audio": { "sample_rate": 48000, "channels": 2, "frames": 5760000,
             "clip_in_frame": 1440000, "clip_out_frame": 2400000,
             "segment": { "youtube_id": "abc123", "video_t0": 41.2, "playback_rate": 1.0,
                          "contiguous": true, "gaps": [] },
             "peak_dbfs": -3.1 },
  "client": { "ext_version": "0.3.0", "chrome": "143" } }
```
→ `202 {"capture_id", "status":"queued"}`. A repeat of the same `capture_id` gets `200` with the existing status (idempotent). The service saves the segment as `segment.wav`, cuts `clip.wav = segment[in:out]` (trimmed to the downbeat if warp fallback is needed), and analyzes `segment.wav`.

**GET `/v1/events?after=<seq>`** (WebSocket upgrade) → `event.v1` messages:
```json
{ "schema":"event.v1", "seq": 42, "type": "capture.ready", "capture_id":"…",
  "clip_path": "/Users/…/library/2026/12/<id>/clip.wav",
  "track_name": "Artist – Title", "clip_name": "92 BPM · D min", "color": "green|yellow|red",
  "bpm": { "value": 92.0, "level":"green", "candidates":[92.0,46.0], "reasons":[] },
  "key": { "value":"D minor", "level":"yellow", "candidates":["D minor","F major"], "reasons":["skey_margin_low"] },
  "downbeat": { "sample_time_s": 0.512, "level":"green" },
  "warp": { "mode":"markers", "markers":[{"beat_time":0,"sample_time":0.512},{"beat_time":32,"sample_time":21.382}],
            "warp_mode": 0 },
  "review": { "needed": true, "summary": "Key unsure: D min / F maj?" } }
```
Other types: `analysis.result` (the reply to an analyze request, delivered on the same socket), `lease_lost`, `ping`.

**Device → service (same WS)**, `device-msg.v1`: `{"type":"hello","role":"inserter","after":41,"device_version":"0.2.0","live":"12.4.16"}`, `{"type":"ack","seq":42,"status":"inserted|duplicate|failed","detail":"…"}`, `{"type":"analyze","request_id":"…","path":"/abs/file.wav"}`. The service resends unacked events on reconnect. `failed` gets retried up to 3 times, then the event is marked `failed` and surfaces in `/v1/health` and in a notification.

**POST `/v1/analyze`** `{path}` → `analysis-result.v1`, synchronous, for scripts and tests. The device uses the WS `analyze` message so that one connection carries everything.

**POST `/v1/reviews`** (`review.v1`): `{capture_id | path, bpm_verdict: "correct|wrong|octave", true_bpm?, key_verdict: "correct|wrong|relative", true_key?, source: "needs_review|green_audit"}`. These rows are written to `labels` in SQLite, and `golden/export_labels.py` turns them into manifest rows.

**GET `/v1/health`**: models loaded, queue depth, unacked events, failed events, last error, version, inserter connected.

### 3.4 Confidence: exact rules (initial; constants live only in `thresholds.toml`)

Inputs per capture: segment length `L` in seconds, Beat This! beats `b_i` and downbeats `d_j`, Essentia `(bpm_E, conf_E)`, S-KEY window probabilities `P_w` (W×24), Essentia key `(k_E, strength_E)`, metadata `(bpm_M?, key_M?)`.

**BPM**
- `bpm_A` = 60 / slope of the LS fit of `b_i` on `i` (E5). `jitter` = std of residuals / period. `drift` = CV of the LS-fit BPM over consecutive 8-beat windows.
- `rel(x,y)`: `same` if |x/y − 1| ≤ `bpm_same_tol` (0.015); `octave` if x/y is within tolerance of 2 or ½; `third` if within tolerance of 3/2 or 2/3; otherwise `different`.
- **green** iff `L ≥ 30` ∧ `rel(bpm_A,bpm_E)=same` ∧ `conf_E ≥ conf_min` (1.5) ∧ `drift ≤ 0.02` ∧ (`bpm_M` absent ∨ `rel(bpm_A,bpm_M)=same`).
- **red** iff `rel(bpm_A,bpm_E) ∈ {third, different}` ∨ `drift > 0.05` ∨ `L < 10`.
- otherwise **yellow**. This covers any `octave` relation with any source (A2) and metadata disagreement (A3).
- Value reported: `bpm_A`. If metadata is octave-related, the candidates show both values; the value is not changed silently.

**Key**
- `p` = mean of `P_w`. `top1, top2` = argmax pair. `margin` = p[top1] − p[top2]. `vote` = share of windows whose argmax = top1.
- `relk(a,b)`: `same`, `relative`, `parallel`, `fifth`, or `other`.
- **green** iff `L ≥ 30` ∧ `relk(top1,k_E)=same` ∧ `margin ≥ margin_min` (to calibrate; placeholder 0.05) ∧ `vote ≥ 0.6` ∧ (`key_M` absent ∨ `relk(top1,key_M) ∈ {same}`).
- **red** iff `relk(top1,k_E)=other` ∨ `L < 10`.
- otherwise **yellow**. The runner-up shown is `k_E` if it differs from top1, else top2.

**Downbeat**: green iff the mode of downbeat spacing ∈ {3,4} beats with share ≥ 0.8. Otherwise yellow, and the warp anchors on the first beat.

**Clip color** = the worst of BPM and key (downbeat yellow only adds a reason; it does not color the clip, per charter R1 scope). **Calibration knobs** (fit on the golden set): `margin_min`, `conf_min`, `bpm_same_tol`. That is three knobs, no more, while n < 150.

**CI gate (golden.yml)**
1. Per-clip regression against `baseline.json`: **fail** if any clip goes from (correct ∧ green) or (any ∧ non-green) to (wrong ∧ green). This is deterministic and meaningful at any n.
2. Silent-error rate SER = wrong∧green / green, with a Clopper–Pearson 95% upper bound. **Fail** if the point estimate exceeds `ser_max` (start at 0). The upper bound is reported and not gated (it can't pass at n=50).
3. Green coverage ≥ `green_floor` (0.4) or **fail** (A6).
4. Report accuracy: BPM (strict, octave-tolerant), key (exact, MIREX weighted via `mir_eval.key`), false-alarm rate.
5. "Correct" definitions come from the manifest columns `bpm_ok_octaves` and `key_ok_relative` (per clip, user-chosen; see Q2).
6. To accept a new baseline: run `golden/run.py --accept`, which commits `baseline.json` (reviewed in the PR diff).

---

## 4. Feature breakdown

The spikes are features too: their deliverable is `docs/spikes/Sx.md` with answers and a tiny proof script. Features marked ∥ can start on day 1.

| F | Name | Depends | Scope | Acceptance (testable) |
|---|---|---|---|---|
| **F0a S1** ∥ | LOM insert + warp spike | — | In Live 12.4.16: `create_audio_track(-1)`, `create_audio_clip(abs)`, `warping`, both `add_warp_marker` call forms from `js` and `v8`, the deferred-warping race, interaction with the "Auto-Warp Long Samples" pref, `color`, `file_path` scan for dedupe, `detail_clip` observe. Answer v8 vs js and whether v8 supports `require`. | Doc records the working call form. A 92 BPM click WAV with its first downbeat at 0.512 s lands warped, and stays in sync over 8 bars at project tempos 80 and 120 (user ears + a read-back of `warp_markers`). |
| **F0b S2** ∥ | tabCapture on samplette.io | — | MV3 arm by action click, offscreen `USER_MEDIA`, passthrough playback, worklet PCM at 48 kHz, survives Samplette next/prev, LNA (E16), `ytframe` content script access to `<video>` (currentTime, seeking, rate), whether a `commands` press can arm (nice-to-have), stable extension id via `key`. | 60 s of a known YouTube test tone captured; spectral peak within ±1 Hz; no audible dropout; capture survives 3 next-sample clicks; seek events logged with video time. |
| **F0c S3** ∥ | Analysis stack + notifications | — | Mostly done here (§0). Remaining: notification from a LaunchAgent (osascript vs terminal-notifier), RSS under launchd, Linux x86_64 CI install of the same lock. | `uv sync` on ubuntu and macOS from one lock; doc lists RSS and latency; a notification is seen from a launchd job. |
| **F0d S4** ∥ | Node for Max lifecycle | — | Does `node.script` start with the audio engine off? Autostart on set load, restart after crash, Node 22 global WebSocket from N4M, message rate limits. | Doc plus a tiny patch proving reconnect after `script stop/start` and after the WS server restarts. |
| **F1** ∥ | Repo skeleton + CI | — | Layout §3.1; `ci.yml` on ubuntu: ruff+pytest (service), vitest+tsc+eslint (extension), node:test on **Node 22** (device), schema codegen freshness; path filters; uv and model caches. | A PR with a trivial change in each package runs green in under 6 min; no macOS jobs on PRs. |
| **F2** | Contracts | F1 | Schemas §3.3, fixtures, codegen (datamodel-code-generator → pydantic; json-schema-to-typescript → d.ts). | Every fixture validates in py and ts tests; invalid fixtures are rejected; codegen drift fails CI. |
| **F3** ∥ | Analysis estimators | F1, S3 | `tempo_beatthis` (LS fit, jitter, drift, downbeat spacing), `tempo_essentia`, `key_skey` (vendored, windowed, probs), `key_essentia`, model fetch with sha256. Pure functions `(np.ndarray, sr) → dataclass`. | Unit: LS-fit BPM within 0.1% on synthetic clicks at 70/92/128/174; peak RSS < 2.5 GB on a 180 s segment; warm total < 10 s on M-series; offline run works after install. |
| **F4** | Fusion + confidence + warp math | F2 (types); stubs of F3 | `fusion.py`, `confidence.py`, `warp.py` exactly as §3.4/A12, table-driven from `thresholds.toml`. | Table tests: ≥ 1 case per rule branch (octave→yellow, metadata disagree→yellow, `third`→red, short→red…). Warp markers place beat 4N at the correct sample time to 1 ms. |
| **F5** | Golden harness + gate | F3, F4 | `golden/run.py`, manifest format, baseline diff, CP bounds, report, `golden.yml`. Interim set: synthetic for plumbing only, clearly labeled "not calibration". | The gate fails on an injected wrong-green clip; passes on baseline; report renders; a run without audio files exits with a clear "skipped: no audio" status instead of passing silently. |
| **F6** | Service API + outbox + library | F2 | Endpoints §3.3, SQLite WAL, outbox with seq/ack/retry, inserter lease, idempotent captures, append-only library, segment→clip cutting, best-effort notify. | TestClient: kill the service between ingest and ack, restart, the event is redelivered exactly once to the reconnecting device; a duplicate POST returns the same id; two inserters → older gets `lease_lost`. |
| **F7** | Extension capture core | F2, S2 | Offscreen recorder, ring buffer (chunked Float32, default 180 s ≈ 69 MB at 48k stereo), timeline map, segment selection, WAV encode, **upload directly from offscreen** (never push 30 MB through `runtime.sendMessage`), retry with backoff to IndexedDB-free memory queue (≤ 3 pending). | vitest: ring wrap, timeline segment selection with seeks and video changes, WAV header byte-exact. Playwright (`--allowlisted-extension-id`): test-tone page, mark in/out, mock service receives WAV with length ±50 ms and correct meta. |
| **F8** | Samplette scrape + YT frame | F2, S2 | `scrape.ts` against saved fixture HTML (5 pages the user saves); `ytframe.content.ts` events; `scrape_version` + warnings, never throws. | Fixture tests pass on 5 saved pages; missing fields give warnings, not errors. |
| **F9** | Extension UX | F7, F8 | Arm/disarm popup, commands (`mark-in`, `mark-out`, `capture-last-30s`, global Ctrl+Shift+digit options), badge (armed / uploading / last level color), options page (port). | Manual checklist; unit tests for badge state machine. |
| **F10** | Device core (pure JS) | F2, S1 | `insert-plan.js`, `apply.js` (dedupe by `file_path`, deferred warping handling per S1), `analyze-clip.js`. | node:test on Node 22 with FakeLom: correct op order; replaying an event yields `duplicate`; failure in `add_warp_marker` → fallback path + `failed` detail. |
| **F11** | Device shell | F10, S4, F6 | Unfrozen `.amxd`, `n4m-client.js` (WS cursor persisted in `pattr` or a file), `lom-v8.js`, Needs-review list UI, self-test button (inserts a bundled click WAV). | Manual in Live: self-test passes; with the service down, 3 captures → start service → all 3 inserted once; restart Live → no duplicates. |
| **F12** | Analyze-in-Live (R5) | F11, F6 | detail_clip observer, `live.drop`, panel, Apply (rename, color, warp). | Manual: clicking 5 library clips shows the same values as `/v1/analyze`; Apply on a fresh clip produces the same warp as capture insert. |
| **F13** | Ops + install | F6 | launchd plist (KeepAlive, ThrottleInterval, logs to `~/Library/Logs/crate-capture/`), `install.sh` (uv sync, model fetch, plist load), `doctor.sh`, release dir + `current` symlink. | Fresh-user dry run: install → health green within 30 s of login; `launchctl kickstart -k` survives; rollback script restores the previous tag in under 1 min. |
| **F14** | Sync-folder copy (R6) | F6 | Copy-out queue, checksum verify, offline tolerant, never on the critical path. | 20 captures with the sync folder unmounted, then mounted → all copied, sha256 match; insert latency unaffected. |
| **F15** | Review loop + green audits | F6, F11, F5 | Device "Confirm / Fix" on review items (×2, ÷2, pick candidate, type key); 1-in-10 random green audit prompt (configurable, can be off); `/v1/reviews`; label export. | A label recorded from the device appears in `golden/export_labels.py` output; audit rate honored ±5% over 200 simulated captures. |
| **F16** | E2E + release | F7, F6, F11 | `release.yml` on tag: full CI + golden (self-hosted or macOS) + artifacts (extension zip, service wheel/lock, unfrozen device + manual freeze checklist). | A tag produces a GitHub Release with the artifacts; the manual Live checklist is signed off in `.team/release/`. |

Critical path: S1 → F10 → F11 → F12. F3/F4/F5/F6/F7 run in parallel after F1/F2.

---

## 5. Delivery and rollout

**Week-0 order (parallel lanes):**
- Lane Live: S1 → F10 → F11 (self-test with a hard-coded WAV = M1).
- Lane Browser: S2 → F7 → F8 → F9.
- Lane Analysis: F3 → F4 → F5.
- Lane Service/Ops: F1 → F2 → F6 → F13.

**First vertical slice (ship 1):** extension → service with a **red-everything stub analyzer** → device inserts, warps from the stub's "no-markers" mode (Live auto-warp) and colors red. This satisfies R2/R4 shape end to end and is R1-safe.

**Ship 2:** real estimators plus the confidence engine behind `analysis.enabled_levels = ["yellow","red"]`: the system can't emit green yet, so everything is reviewed. **Ship 3:** enable green once the golden gate passes on real user-labeled audio (≥ 50 clips). **Ship 4:** R5, R6, review loop.

**Deploy:**
- Service: `ops/release.sh <tag>` checks out the tag into `~/Library/Application Support/crate-capture/releases/<tag>`, runs `uv sync --frozen`, and swaps the `current` symlink. The plist runs `current/.venv/bin/python -m crate_capture` (not `uv run`, which avoids resolver work at boot) and is reloaded with `launchctl kickstart -k`.
- Extension: `wxt build` into `releases/<tag>/extension`, loaded unpacked from a stable path `~/…/crate-capture/extension-current` (a symlink, so Chrome keeps the same id). Reload from `chrome://extensions`.
- Device: `releases/<tag>/device/CrateCapture.amxd` is copied into the User Library as `CrateCapture.amxd`; the previous version is kept as `CrateCapture-<prevtag>.amxd`.
- Schema compatibility: the service accepts `vN` and `vN-1` messages, so the extension, service and device can be upgraded independently.

**Rollback:** `ops/release.sh --rollback` re-points the symlinks to the previous tag and kickstarts. The SQLite schema is migrated forward-only with additive columns. A migration that isn't additive needs a backup copy taken by `release.sh` before migrating.

**CI/CD (cost-aware):**
- `ci.yml` (PR + main): ubuntu only, path-filtered jobs, caches for uv, npm and the Beat This! checkpoint. Target under 6 min.
- `golden.yml`: `workflow_dispatch`, nightly, and on tags. It runs on a **self-hosted runner on the user's Mac** (label `golden`) because the golden audio is copyrighted, shouldn't leave the machine, and the canonical platform for float-sensitive borderline cases is the production arm64 box. Fallback: `macos-14` arm64 with LFS audio, at a 10× minute cost. See Q3.
- `release.yml`: on tag `v*`: CI + golden + build artifacts + GitHub Release. Pushing the tag is the deploy trigger; the local machine pulls with `release.sh`. The pipeline never deploys to the Mac automatically.

---

## 6. Risks (top, with containment)

| Risk | Likelihood / impact | Containment |
|---|---|---|
| `add_warp_marker` / deferred warping can't be driven reliably from JS | Med / High (R4) | S1 first. Two-marker approach; fallback to a downbeat-trimmed file + auto-warp + forced yellow. |
| Silent errors higher than believed (correlated estimators, small n) | High / High (R1) | Red-by-default rollout, per-clip regression gate, CP bound reported, green audits in the wild, green only after real labels. |
| Analysis polluted by multi-song/scrubbed ring buffer | High (without A1) / High | Timeline map + contiguous segment selection; reason codes. |
| Python 3.12 / essentia dev1389 / torch 2.7 lock rots | Certain over 12 months / Med | Lock file; Essentia isolated behind 2 modules; vendored S-KEY can move to newer torch on our schedule. |
| Memory pressure beside Ableton (≈ 1.8 GB peak) | Med / Med | Windowed S-KEY, sequential estimators, `gc` + `torch.set_num_threads(2)` so audio dropouts in Live are less likely [U: measure in S3 while Live plays]. |
| Samplette DOM changes | High / Low | Scrape never blocks capture; missing metadata only removes a prior; fixture tests plus `scrape_warnings` surfaced in the badge. |
| Chrome policy changes (LNA, offscreen) | Med / High | S2 verifies; Playwright e2e on every PR catches regressions in Chrome stable. |
| Node for Max not running | Med / Med | Service-side outbox + replay; device shows "service offline" / "N4M offline" states. |
| AGPL contamination if the repo goes public | Low / Med | Module boundary; README states the license situation; Q5. |
| CI cost | Med / Low | Ubuntu-only PR CI; golden on self-hosted. |

---

## 7. Open questions for the leader

- **Q1.** Accept the R9 reinterpretation (durable queue in the service; device replays by cursor)? I believe it meets the intent of the charter's wording without contradicting it.
- **Q2 (user taste/ears).** What counts as "wrong" for the gate? My proposal: BPM octave error = **wrong** (it breaks warping); key relative major/minor = per-clip flag `key_ok_relative`, default **wrong** for green purposes but scored separately in the report.
- **Q3 (user permission).** Golden audio storage and runner: (a) self-hosted runner on the user's Mac with audio local (my pick; it registers a runner, i.e. persistent config on the machine), or (b) Git LFS in the private repo plus macOS hosted runners (LFS quota, 10× minutes). Either way the user has to label clips (the charter already says so).
- **Q4.** May we fetch public datasets with tempo/key labels (GTZAN key/tempo annotations, GiantSteps) as a *secondary* calibration set? It's a domain mismatch (EDM/pop vs Samplette's soul/jazz/funk), and it's a download the user must approve.
- **Q5.** License for the repo (private now). If it ever goes public: AGPL-3.0, or drop Essentia and replace the second estimators with librosa-based ones (ISC)?
- **Q6.** Decide v8 vs js after S1 (I expect v8: modern JS, and Max 9.1.5 ships it). Leader confirms once S1 reports.
- **Q7.** Ring-buffer length (memory vs context): 180 s default?
