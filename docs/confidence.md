# Confidence levels and reason codes

Every BPM and key result carries a level: **green**, **yellow** or **red** (R1). Yellow and red always alert:
the clip is coloured, its name gets `?`, it is listed under "Needs review", a notification is shown, and the
extension badge counts it.

Code: `service/src/crate_capture/scoring/` (pure). Constants: `service/src/crate_capture/thresholds.toml`.
This page is the **canonical reason registry**; `tests/unit/scoring/test_registry.py` fails if the code emits a
code that is not in the table below, or if the table lists a code the code does not know.

## How a level is decided

- A dimension (BPM, key, downbeat, system) is **red** if any red rule fires.
- Otherwise it is **green** only if **every** green condition holds.
- Otherwise it is **yellow**, with one reason per failed condition.
- A red dimension lists its red reasons first, then every failed green condition.
- **Clip level** = the worst of BPM, key, downbeat and system.

Fixed rules from the charter:

- An octave BPM relation (x2, /2) or a relative key is **never green**, at any margin.
- Metadata (Samplette) can lower a level but never makes anything green. When Samplette's tempo is an octave
  of the analysis, the Samplette value is used and the result is at most yellow.
- Audio with under 30 s of activity is never green; under 10 s it is red.
- A fused tempo of 70-95 BPM is never green (`OCTAVE_AMBIGUOUS`): its double, 140-190, is just as plausible
  (user, 2026-12-21; both estimators read a 171.43 BPM D&B track as 85.7). The warp still follows the beats.
- Downbeat doubt caps the clip at yellow and adds `?` to the BPM part of the name.
- The name always shows the tempo the clip is warped to (`warp_bpm = m · A`), never a different number.

### BPM

Relations use `bpm_rel` with 2 % tolerance: `same`, `octave` (x2 or /2), `third` (x1.5 or /1.5), `different`.
"Metadata agrees with an estimator" (Amendment M4 and the non-octave split rule) uses 4 % or ±0.5 BPM,
whichever is larger.

Fusion: `A` = Beat This tempo (else Essentia, `MODEL_FALLBACK`).
1. If Beat This and Essentia disagree by a non-octave ratio (`third`/`different`) and Samplette agrees with Beat
   This: value = `A` (yellow `EST_DISAGREE`). Leader ruling 2026-12-21.
2. Else, if Samplette's tempo is `same` or `octave` of `A`: value = Samplette.
3. Else, if Beat This and Essentia are not `same` and Samplette agrees with Essentia (M4): value = Samplette;
   the warp rescales the measured beats by an octave factor only. Within 4 % of `2A`/`A/2`: yellow
   `META_RESOLVED`; otherwise red `ESTIMATOR_CONFLICT` (warp stays on the measured beats).
4. Else value = `A`.

**Consumers show `warp_bpm` (or the clip name), not `bpm.value`.** Under M4 or rule 2 the stored value can be
Samplette's (e.g. 207 when the clip is warped to 200); the panel may show it as "Samplette: 207".

| Green iff all | Fails with |
|---|---|
| active ≥ 30 s | `AUDIO_SHORT` |
| beats ≥ 16 | `FEW_BEATS` |
| Beat This `same` as Essentia | `EST_OCTAVE`, `EST_DISAGREE` (yellow), `MODEL_FALLBACK` |
| Essentia confidence ≥ 1.5 | `LOW_BEAT_CONF` |
| drift known and ≤ 2 % | `TEMPO_DRIFT` |
| phase jumps ≤ 1 | `PHASE_JUMPS` |
| value, warp tempo and the number the name shows (after rounding) all outside the octave-risk band [70, 95] (even if both estimators and Samplette agree) | `OCTAVE_AMBIGUOUS`; the name shows the double, e.g. `85.7 BPM? (171.4)` |
| no Samplette tempo, or `same` as `A` | `META_OCTAVE`, `META_RESOLVED`, `META_DISAGREE` |
| the clip gets warp markers | `WARP_UNAVAILABLE` (red) |

Red: `TOO_SHORT`, `NO_BEATS`, `ESTIMATOR_CONFLICT` (non-octave estimator split and Samplette does not agree with
Beat This, including no Samplette tempo), `DRIFT_SEVERE` (> 5 %), `PLAYBACK_RATE`, `WARP_UNAVAILABLE` (no
tempo, an anchor at or past the clip end, or an empty clip: Live would play at its own guessed tempo, so the
clip is never green; the BPM part of the name gets `?`).

### Key

Fusion: `A` = S-KEY top-1 (else edma, `MODEL_FALLBACK`). If Samplette's key is `same` or `relative` of `A`:
value = Samplette. Else if Samplette equals the edma key (M4): value = Samplette, `KEY_META_RESOLVED`. Else `A`.

| Green iff all | Fails with |
|---|---|
| active ≥ 30 s | `AUDIO_SHORT` |
| S-KEY `same` as edma | `EST_RELATIVE`, `EST_PARALLEL`, `EST_FIFTH`, `KEY_META_RESOLVED`, `MODEL_FALLBACK` |
| margin known and ≥ `margin_min` (0.5, interim) | `LOW_MARGIN` |
| vote known and ≥ 0.6 | `LOW_VOTE`, `KEY_SINGLE_WINDOW` |
| no Samplette key, or `same` as `A` | `META_RELATIVE`, `KEY_META_RESOLVED`, `META_DISAGREE` |

Red: `TOO_SHORT`, `KEY_FAILED`, `EST_DISAGREE` (`other` and Samplette equals neither), `VERY_LOW_MARGIN`
(< 0.03), `PLAYBACK_RATE`.

### Downbeat

Green iff at least 3 downbeats, spacing mode 3 or 4 beats, and ≥ 80 % of spacings equal the mode. Otherwise
yellow `DOWNBEAT_UNRELIABLE`: beat 0 is the first beat and the bar is 4 beats.

### Warp plan

First marker at the anchor, last marker at the end of `clip.wav` (Live plays audio after the last marker at
its own tempo). The anchor must be at least 10 ms before the clip end. Under `DRIFT_SEVERE`, one marker per
measured beat: beats are deduplicated and kept only if at least max(¼ beat, 10 ms) apart and before the end; with
no usable beat after the anchor there is no warp (red `WARP_UNAVAILABLE`). Every plan passes F2's executor.

### System

Red, yellow or informational codes from capture health and the pipeline; see the table. Segment-context codes from F7 (`META_INCOMPLETE`, `TRACK_BOUNDARY_NEAR`,
`REGION_HAS_GAP`, `REGION_CLAMPED` yellow; `CLIP_TOO_SHORT` red under 1.0 s) cap the clip at their level and
never raise it (wave 2 rulings A2–A8). NaN or infinity anywhere
in the signals gives a red `INVALID_SIGNALS` result (named like a failed analysis), even with validation off.

### Pipeline failures (F12)

The analysis runs in a child process; the service scores its signals. Each capture gets up to 3 attempts
(counted before the work starts, so a service crash mid-job also uses one). Then it is inserted red, unwarped,
named `?? BPM · ?? key !`, and an alert is raised:

- `ANALYSIS_FAILED`: the child crashed, hung (120 s), or sent a reply that failed validation 3 times; or the
  capture metadata does not describe its audio (no retry).
- `ANALYZER_UNAVAILABLE`: the models could not load (missing or corrupt weights), alerted within about
  10 s. Fix the models (`crate-capture fetch-models`). Ruling A4 says such a capture then needs `redeliver`,
  but `redeliver` re-sends the stored red result; it does not re-analyse. Re-analysis is the follow-up
  command of ruling A5.
- `BUFFER_UNREADABLE`: the stored buffer cannot be read; finalised at once.
- `SILENT_CAPTURE`, `SILENT_INPUT`, `CLIP_TOO_SHORT`: the models are never run; the result is red.

`POST /v1/analyze` (a clip already in Live) reads WAV, AIFF and FLAC only; any other file gets
415 `UNSUPPORTED_AUDIO` and a message the device shows. If the child fails on the file, the answer is a red
`ANALYZER_UNAVAILABLE` result: no warp, and the device only prefixes the clip's current name with `? `.
A `PEAK_MISMATCH` note (meta peak vs sample peak) is written to `analysis-<n>.json` and the log only.

## Names

`{bpm} · {key}`, e.g. `85 BPM · D min` (green), `174 BPM? (87) · C maj` (BPM yellow, runner-up in brackets),
`85 BPM · D min / F maj?` (key yellow), `85 BPM? · D min` (downbeat doubt). No value: `?? BPM`, `?? key`.
A non-green clip whose name has no `?` gets ` ?`; a system red gets ` !`. A new capture whose analysis failed is
named `?? BPM · ?? key !`; an existing Live clip whose analysis failed only gets a `? ` prefix.

BPM in names: an integer if within 0.05 of one (inclusive), else one decimal.

## Audit and calibrating

While `calibrated = false` in `thresholds.toml`, results show a **calibrating** badge, and a green clip is an
**audit** clip when `int(capture_id[-4:], 16) % 5 == 0` (about 1 in 5). Audit never changes the level.
A result without a hex capture id (e.g. `/analyze` of an existing Live clip) is never audited: audit samples
captures only.

Only `c_es_min`, `drift_max` and `margin_min` are tuned while there are fewer than 150 gold labels; every other
constant is a fixed rule.

**Interim key threshold (2026-12-22, thresholds `2026-12-22a`).** `[key] margin_min = 0.5` (was 0.08), `vote_min`
stays 0.6, from F11's calibration on GiantSteps Key (`docs/calibration-report.md`, key): held-out half 1.8 %
wrong-green, 46 % green. EDM-only secondary data, so the value is **interim until about 100 user labels exist**;
then it is re-tuned on gold labels. Rule semantics are unchanged: green still needs every check.

## Reason registry

| Code | Dimension | Severity | Meaning |
|---|---|---|---|
| `AUDIO_SHORT` | bpm, key | yellow | Active audio under 30 s: never green |
| `TOO_SHORT` | bpm, key | red | Active audio under 10 s |
| `MODEL_FALLBACK` | bpm, key | yellow | One of the two estimators gave nothing (if it was the primary, the other one is used) |
| `META_DISAGREE` | bpm, key | yellow | Samplette metadata disagrees with the analysis |
| `EST_DISAGREE` | bpm, key | bpm: yellow; key: red | BPM: estimators disagree (not an octave) and metadata agrees with Beat This: value = Beat This. Key: estimators unrelated and metadata matches neither |
| `PLAYBACK_RATE` | bpm, key | red | The tab played at a rate other than 1.0 |
| `FEW_BEATS` | bpm | yellow | Fewer than 16 beats |
| `EST_OCTAVE` | bpm | yellow | Beat This and Essentia differ by x2 or /2 |
| `META_RESOLVED` | bpm | yellow | Beat This and Essentia are an octave apart; metadata sides with Essentia, sets the value (M4) |
| `ESTIMATOR_CONFLICT` | bpm | red | Beat This and Essentia disagree by a non-octave ratio and metadata does not side with Beat This |
| `LOW_BEAT_CONF` | bpm | yellow | Essentia beat confidence under 1.5 (or unknown) |
| `TEMPO_DRIFT` | bpm | yellow | Tempo drift over 2 % (or unknown) |
| `DRIFT_SEVERE` | bpm | red | Tempo drift over 5 %: warp uses one marker per beat |
| `PHASE_JUMPS` | bpm | yellow | More than one phase jump in the beat sequence |
| `META_OCTAVE` | bpm | yellow | Samplette tempo is an octave of the analysis: Samplette value used |
| `NO_BEATS` | bpm | red | No tempo from either estimator |
| `OCTAVE_AMBIGUOUS` | bpm | yellow | Tempo in the octave-risk band 70-95 BPM: the double (140-190) is as plausible; name shows it |
| `WARP_UNAVAILABLE` | bpm | red | No warp markers (no tempo, anchor at or past the clip end, or empty clip): Live would guess |
| `EST_RELATIVE` | key | yellow | S-KEY and edma give relative keys (e.g. F major / D minor) |
| `EST_PARALLEL` | key | yellow | S-KEY and edma give parallel keys (same tonic, other mode) |
| `EST_FIFTH` | key | yellow | S-KEY and edma are a fifth apart |
| `KEY_META_RESOLVED` | key | yellow | Key estimators disagree; metadata equals one of them and sets the value (M4) |
| `LOW_MARGIN` | key | yellow | S-KEY top-2 margin under margin_min (0.5, interim) or unknown |
| `VERY_LOW_MARGIN` | key | red | S-KEY top-2 margin under 0.03 |
| `LOW_VOTE` | key | yellow | Under 60 % of S-KEY windows vote for the top key |
| `KEY_SINGLE_WINDOW` | key | yellow | Clip too short for more than one S-KEY window: no vote |
| `META_RELATIVE` | key | yellow | Samplette key is the relative of the analysis key: Samplette value used |
| `KEY_FAILED` | key | red | No key from either estimator |
| `DOWNBEAT_UNRELIABLE` | downbeat | yellow | Downbeats too few or irregular: beat 0 = first beat, name gets ? |
| `ANALYSIS_FAILED` | system | red | Analysis failed 3 times; inserted unwarped as ?? BPM · ?? key ! |
| `ANALYZER_UNAVAILABLE` | system | red | The analysis models could not load (3 tries), or analysis of an existing Live clip failed (clip only gets a ? prefix). Fix the models, then re-analyse (follow-up command) |
| `REGION_SPANS_TRACKS` | system | red | The marked region crosses a track change |
| `SILENT_INPUT` | system | red | Under 1 s of non-silent audio in the segment |
| `SILENT_CAPTURE` | system | red | The capture is digital silence (muted tab or peak 0); never analysed |
| `CAPTURE_NO_INPUT` | system | red | Silent region and a dead capture input (no audio from the tab): not the music |
| `UNSAVED_CLIP` | system | red | The Live clip has no file path (not saved) |
| `INSERT_FAILED` | system | red | The device could not insert the clip |
| `WARP_FAILED` | system | red | The device could not write the warp markers |
| `CAPTURE_DROPOUTS` | system | yellow | The capture dropped audio quanta |
| `TIMELINE_MISSING` | system | yellow | No track timeline: segmentation used silence only |
| `WARP_FALLBACK` | system | yellow | Clip was trimmed to the anchor (clip_mode=aligned) |
| `META_INCOMPLETE` | system | yellow | Capture metadata incomplete: no buffer_start_frame (0 assumed), a Samplette title that no timeline entry confirms (not used), or no reliable track name at all (A15) |
| `TRACK_BOUNDARY_NEAR` | system | yellow | The region is within 250 ms of a track change |
| `REGION_HAS_GAP` | system | yellow | Silence gap inside the region, silence over 1.0 s at a region edge, or under 50% of the region active |
| `REGION_CLAMPED` | system | yellow | The region start was clamped to the oldest buffered audio |
| `CLIP_TOO_SHORT` | system | red | Marked region under 1.0 s, or under 1.0 s of active audio in it; never analysed |
| `UNSUPPORTED_AUDIO` | system | red | The file is not WAV, AIFF or FLAC, or cannot be decoded: nothing was analyzed (/analyze 415) |
| `BUFFER_UNREADABLE` | system | red | Captured audio unreadable: nothing was analyzed |
| `INVALID_SIGNALS` | system | red | The signals contained NaN or infinity: nothing was scored |
| `ALERT_FAILED` | system | info | The macOS notification could not be shown (level unchanged) |
| `AUDIT_WRONG_GREEN` | system | red | A human review (audit, Needs review, /label) found a green wrong: alert, result unchanged |
| `SYNC_FAILED` | system | info | A copy to the sync folder failed; retried later |
| `SYNC_DIR_INVALID` | system | info | Sync folder missing or unusable; nothing copied |
| `SYNC_SOURCE_MISSING` | system | info | A capture file left the library before sync |

§4.4 of the spec used `EST_DISAGREE_META_RESOLVED`; Amendment M4 renamed it (`META_RESOLVED` for BPM,
`KEY_META_RESOLVED` for key). The old name is never emitted. `EST_DISAGREE` is yellow for BPM and red for key.
