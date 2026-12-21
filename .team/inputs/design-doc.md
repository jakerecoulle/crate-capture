# Samplette → Ableton: design doc (approved 2026-12-20)

Source: https://claude.ai/artifact/2Dtf6gJguT5QRWk9ZbLqoF (diagrams omitted here; text is complete).

## TL;DR
- Press a hotkey on samplette.io. Seconds later a warped audio track, named with BPM and key, lands in the open Ableton Live set.
- Low confidence is loud: yellow/red results recolor the clip, notify the user and land in a review list. **Top priority.**
- Click any audio clip already in Live to get its key, BPM and confidence.
- v1: three local parts (Chrome extension → local Python analysis service → Max for Live device), $0. v2 moves analysis + storage to Cloudflare R2, Supabase and Modal.
- Not a VST: plugins can't create tracks. Max for Live can (user has Live 12 Suite 12.4.16 on macOS).

## Goals / non-goals (v1)
| Goals | Non-goals |
|---|---|
| Alert whenever BPM or key confidence is low (top priority) | Other DAWs |
| One action from "I hear it" to "it's on a track" | Automatic stems (Live 12.3+ does it on right-click) |
| Analyze any audio clip already in Live | Dragging session clips onto the device (Live doesn't allow it) |
| Clip warped to the project tempo | Downloading audio from YouTube |
| A cloud copy of every capture | Multi-user, auth |

## Architecture (v1)
Samplette tab (YouTube player; DOM has title, artist, year, YouTube video id; a "Metadata" dialog shows Key + Tempo from Discogs/AcousticBrainz when present) → **Chrome extension** (content script scrapes metadata; offscreen document does tab capture; ring buffer → WAV) → `POST WAV + metadata` → **Analysis service** (Python, FastAPI, launchd; Beat This! for BPM/downbeat; S-KEY + Essentia for key; fuses with metadata) → `event: path, BPM, key` (WebSocket) → **Max for Live device** (Node for Max: WebSocket + files; `js` object: Live API; creates track, clip, warp, name) → Live set. Device also `POST /analyze` for a clicked clip. Analysis service syncs library to cloud storage in background (dashed, off critical path).

Flow: user arms tab once (click) → ring buffer on → hotkey in/out → POST → analyze+fuse → event → create track + clip → warp + name clip. Analysis reads the whole ring buffer; only the in/out region becomes the clip.

## Components
| Component | Runs in | Stack | Responsibility |
|---|---|---|---|
| Chrome extension | Chrome MV3 | `tabCapture` (Chrome 116+, getMediaStreamId in SW → offscreen doc getUserMedia), AudioWorklet | Ring buffer of tab audio, WAV encode, scrape Samplette metadata, POST to service |
| Analysis service | Mac, launchd | Python, FastAPI, Beat This!, S-KEY, Essentia | BPM, first downbeat, key; fuse with metadata; save to library; notify device |
| Max for Live device | Live 12 Suite | Node for Max (network, files) + `js` object (Live API) | Create audio track + clip, warp, name, color |
| Cloud sync | Background | Cloudflare R2 / S3, or a Drive folder | Backup and library |

Notes: capture mutes the tab — offscreen recorder must play it back via AudioContext. Use WAV (PCM via AudioWorklet), not MediaRecorder (Opus only). Arm once per session; capture survives Samplette's next/previous sample (SPA).

## Analysis
Metadata is a prior; audio analysis always runs on the whole ring buffer.
| Signal | Primary | Fallback | License |
|---|---|---|---|
| Metadata | Samplette Metadata panel (Discogs/AcousticBrainz) | GetSongBPM lookup by title/artist | — |
| BPM + downbeats | Beat This! (CPJKU, ISMIR 2024, pip `beat-this`) | Essentia RhythmExtractor2013 / TempoCNN | MIT / AGPL |
| Key | Deezer S-KEY (github.com/deezer/skey, ICASSP 2025, ~73% MIREX) | Essentia KeyExtractor (`edma`, `temperley`) | MIT / AGPL |
| Song ID if none | ACRCloud / AudD (paid) | AcoustID (needs ~2 min) | — |

Fusion rule (per BPM and per key): if Samplette has a value and analysis agrees → use Samplette value; if agrees no → analysis + flag "?"; if Samplette has none → analysis value. Agree = BPM within 2% or exactly ×2/÷2; key identical or relative major/minor. Flagged clips show the runner-up ("D min / F maj?").
Dead ends: Spotify audio-features closed to new apps since 2024-11-27; AcousticBrainz stopped collecting 2022.

## Confidence and alerts (top priority)
Every result scored green / yellow / red, separately for BPM and key; the clip takes the worse. Yellow/red always alert.
| Signal | BPM | Key | Lowers confidence when |
|---|---|---|---|
| Estimators agree | Beat This! vs Essentia RhythmExtractor2013 | S-KEY vs Essentia KeyExtractor | fail fusion rule |
| Metadata agrees | Samplette tempo | Samplette key | present and disagrees |
| Model's own score | Essentia beat confidence (0–5.32) | S-KEY top-1 vs top-2 margin if exposed; Essentia key strength | beat conf < 1.5; small margin |
| Tempo steady | spread of beat intervals | — | drift |
| Enough audio | seconds analyzed | seconds analyzed | < 30 s |
Outcomes: Green = clip named "85 BPM · D min". Yellow = name gets "?", macOS notification, device "Needs review" list. Red = red clip, both candidates, notify. Extension badge too; ntfy phone push optional. Red for drift → device can warp on every detected beat. Thresholds calibrated on a golden set of ~50 hand-labeled Samplette clips; CI checks accuracy and calibration.

## Ableton insert (Live API sketch, verify in M1)
```js
var song = new LiveAPI("live_set");
song.call("create_audio_track", -1);
var t = song.getcount("tracks") - 1;
new LiveAPI("live_set tracks " + t).set("name", "Artist - Title");
var slot = new LiveAPI("live_set tracks " + t + " clip_slots 0");
slot.call("create_audio_clip", absPath);   // Live 12.0.5+, absolute path
var clip = new LiveAPI("live_set tracks " + t + " clip_slots 0 clip");
clip.set("name", "85 BPM · D min"); clip.set("warping", 1);
clip.call("add_warp_marker", {beat_time: 0, sample_time: downbeat}); // arg format quirky (forum reports)
```
Keep device in default Live set template. Node for Max doesn't boot while audio engine off → queue events.

## Analyze a clip already in Live
Observe `live_set view detail_clip`, read its `file_path` (audio clips only); also `live.drop` for files from Live browser/Finder (session clips can't be dropped). POST /analyze, same scoring. Device panel shows key, BPM, color; "Apply" renames, colors, warps. v1 analyzes whole source file.

## Options considered
Local service (chosen v1) · Cloud pipeline (v2, same contract) · Watched folder + essentia.js (fallback) · VST (rejected) · Python remote script/AbletonOSC (backup).

## Deployment
| Piece | Tool | Ships how | Cost |
|---|---|---|---|
| Chrome extension | WXT (Vite, MV3) | `wxt build` → load unpacked; later `wxt zip` + `wxt submit` unlisted | $0 ($5 store fee) |
| Analysis service v1 | Python, uv, FastAPI | `uv sync` + LaunchAgent plist | $0 |
| M4L device | Max (Live Suite) | Freeze `.amxd` with node_modules | $0 |
| Audio files v2 | Cloudflare R2 | presigned PUT from Supabase Edge Function | 10 GB free |
| DB/auth/events v2 | Supabase | `supabase db push`, Realtime | free tier pauses after 7 idle days |
| Worker v2 | Modal | `modal deploy` same package | $30/mo credits |
| CI/CD | GitHub Actions | tests + golden-set gate → deploy | free tier |
| Phone alerts | ntfy | HTTP POST | free |

## Milestones
M1 M4L device (WAV → new track, warped on grid; hard-coded path first) → M2 Extension (hotkey saves WAV + metadata JSON) → M3 Analysis service (BPM, key, alerts, click-to-analyze) → M4 Cloud sync (every capture in R2/Drive) → M5 Cloud worker (optional; same API hosted).

## Testing
| Milestone | Driver | Pass when | Runs in |
|---|---|---|---|
| M1 | send_event.py + click-track WAVs | read back track/clip/warp; in sync 8 bars | Mac + Live (manual + self-test button) |
| M2 | test-tone page + hotkey | mock /ingest: WAV length ±50 ms; metadata right on 5 saved pages | CI + Mac |
| M3 | golden set ~50 labeled clips | mir_eval BPM+key accuracy; silent-error rate ~0 | CI |
| M4 | 20 captures, wifi off then on | checksums match; offline captures sync later | CI |
| M5 | golden set vs staging | same numbers as local; p95 latency measured | CI |
Key metric: silent-error rate = wrong-but-green ÷ all green (CI gate). False-alarm rate = correct-but-flagged ÷ all flagged. Start strict.
Tools: vitest + Playwright (extension), pytest + FastAPI TestClient + mir_eval (analysis), `supabase start` (v2), GitHub Actions.

## Risks
Thresholds miscalibrated · warp-marker API quirks · key wrong ~1 in 4 · tempo half/double · Samplette page changes · Node for Max not booted · Supabase pause (v2) · YouTube ToS (personal use).

## Environment facts
macOS (Apple Silicon, Homebrew), Ableton Live 12 Suite 12.4.16, Node 24, Python via uv (system python is 3.9 — do not use), ffmpeg via brew. GitHub user `jakerecoulle`, gh CLI authed, git over SSH.
