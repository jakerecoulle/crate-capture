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
- Downbeat doubt caps the clip at yellow and adds `?` to the BPM part of the name.
- The name always shows the tempo the clip is warped to (`warp_bpm = m · A`), never a different number.

### BPM

Relations use `bpm_rel` with 2 % tolerance: `same`, `octave` (x2 or /2), `third` (x1.5 or /1.5), `different`.
"Metadata agrees with an estimator" (Amendment M4 and the `EST_DISAGREE` red rule) uses 4 % or ±0.5 BPM,
whichever is larger.

Fusion: `A` = Beat This tempo (else Essentia, `MODEL_FALLBACK`).
1. If Samplette's tempo is `same` or `octave` of `A`: value = Samplette.
2. Else, if Beat This and Essentia are not `same` and Samplette agrees with Essentia (M4): value = Samplette,
   `META_RESOLVED`; the warp rescales the measured beats by an octave factor only. If the value is not within
   4 % of `A`, `2A` or `A/2`: red `ESTIMATOR_CONFLICT` (warp stays on the measured beats).
3. Else value = `A`.

| Green iff all | Fails with |
|---|---|
| active ≥ 30 s | `AUDIO_SHORT` |
| beats ≥ 16 | `FEW_BEATS` |
| Beat This `same` as Essentia | `EST_OCTAVE`, `META_RESOLVED`, `MODEL_FALLBACK` |
| Essentia confidence ≥ 1.5 | `LOW_BEAT_CONF` |
| drift known and ≤ 2 % | `TEMPO_DRIFT` |
| phase jumps ≤ 1 | `PHASE_JUMPS` |
| no Samplette tempo, or `same` as `A` | `META_OCTAVE`, `META_RESOLVED`, `META_DISAGREE` |

Red: `TOO_SHORT`, `NO_BEATS`, `EST_DISAGREE` (estimators `third`/`different` and Samplette agrees with neither),
`ESTIMATOR_CONFLICT`, `DRIFT_SEVERE` (> 5 %), `PLAYBACK_RATE`.

### Key

Fusion: `A` = S-KEY top-1 (else edma, `MODEL_FALLBACK`). If Samplette's key is `same` or `relative` of `A`:
value = Samplette. Else if Samplette equals the edma key (M4): value = Samplette, `KEY_META_RESOLVED`. Else `A`.

| Green iff all | Fails with |
|---|---|
| active ≥ 30 s | `AUDIO_SHORT` |
| S-KEY `same` as edma | `EST_RELATIVE`, `EST_PARALLEL`, `EST_FIFTH`, `KEY_META_RESOLVED`, `MODEL_FALLBACK` |
| margin known and ≥ 0.08 | `LOW_MARGIN` |
| vote known and ≥ 0.6 | `LOW_VOTE`, `KEY_SINGLE_WINDOW` |
| no Samplette key, or `same` as `A` | `META_RELATIVE`, `KEY_META_RESOLVED`, `META_DISAGREE` |

Red: `TOO_SHORT`, `KEY_FAILED`, `EST_DISAGREE` (`other` and Samplette equals neither), `VERY_LOW_MARGIN`
(< 0.03), `PLAYBACK_RATE`.

### Downbeat

Green iff at least 3 downbeats, spacing mode 3 or 4 beats, and ≥ 80 % of spacings equal the mode. Otherwise
yellow `DOWNBEAT_UNRELIABLE`: beat 0 is the first beat and the bar is 4 beats.

### System

Red, yellow or informational codes from capture health and the pipeline; see the table.

## Names

`{bpm} · {key}`, e.g. `85 BPM · D min` (green), `174 BPM? (87) · C maj` (BPM yellow, runner-up in brackets),
`85 BPM · D min / F maj?` (key yellow), `85 BPM? · D min` (downbeat doubt). No value: `?? BPM`, `?? key`.
A non-green clip whose name has no `?` gets ` ?`; a system red gets ` !`. A new capture whose analysis failed is
named `?? BPM · ?? key !`; an existing Live clip whose analysis failed only gets a `? ` prefix.

BPM in names: an integer if within 0.05 of one (inclusive), else one decimal.

## Audit and calibrating

While `calibrated = false` in `thresholds.toml`, results show a **calibrating** badge, and a green clip is an
**audit** clip when `int(capture_id[-4:], 16) % 5 == 0` (about 1 in 5). Audit never changes the level.

Only `c_es_min`, `drift_max` and `margin_min` are tuned while there are fewer than 150 gold labels; every other
constant is a fixed rule.

## Reason registry

| Code | Dimension | Severity | Meaning |
|---|---|---|---|
| `AUDIO_SHORT` | bpm, key | yellow | Active audio under 30 s: never green |
| `TOO_SHORT` | bpm, key | red | Active audio under 10 s |
| `MODEL_FALLBACK` | bpm, key | yellow | Primary estimator (Beat This / S-KEY) gave nothing; the other one is used |
| `META_DISAGREE` | bpm, key | yellow | Samplette metadata disagrees with the analysis |
| `EST_DISAGREE` | bpm, key | red | The two estimators disagree and metadata matches neither |
| `PLAYBACK_RATE` | bpm, key | red | The tab played at a rate other than 1.0 |
| `FEW_BEATS` | bpm | yellow | Fewer than 16 beats |
| `EST_OCTAVE` | bpm | yellow | Beat This and Essentia differ by x2 or /2 |
| `META_RESOLVED` | bpm | yellow | Estimators disagree; metadata agrees with one of them and sets the value (M4) |
| `ESTIMATOR_CONFLICT` | bpm | red | Metadata sides with Essentia, but that tempo is not an octave of the beat grid (M4) |
| `LOW_BEAT_CONF` | bpm | yellow | Essentia beat confidence under 1.5 (or unknown) |
| `TEMPO_DRIFT` | bpm | yellow | Tempo drift over 2 % (or unknown) |
| `DRIFT_SEVERE` | bpm | red | Tempo drift over 5 %: warp uses one marker per beat |
| `PHASE_JUMPS` | bpm | yellow | More than one phase jump in the beat sequence |
| `META_OCTAVE` | bpm | yellow | Samplette tempo is an octave of the analysis: Samplette value used |
| `NO_BEATS` | bpm | red | No tempo from either estimator |
| `EST_RELATIVE` | key | yellow | S-KEY and edma give relative keys (e.g. F major / D minor) |
| `EST_PARALLEL` | key | yellow | S-KEY and edma give parallel keys (same tonic, other mode) |
| `EST_FIFTH` | key | yellow | S-KEY and edma are a fifth apart |
| `KEY_META_RESOLVED` | key | yellow | Key estimators disagree; metadata equals one of them and sets the value (M4) |
| `LOW_MARGIN` | key | yellow | S-KEY top-2 margin under 0.08 (or unknown) |
| `VERY_LOW_MARGIN` | key | red | S-KEY top-2 margin under 0.03 |
| `LOW_VOTE` | key | yellow | Under 60 % of S-KEY windows vote for the top key |
| `KEY_SINGLE_WINDOW` | key | yellow | Clip too short for more than one S-KEY window: no vote |
| `META_RELATIVE` | key | yellow | Samplette key is the relative of the analysis key: Samplette value used |
| `KEY_FAILED` | key | red | No key from either estimator |
| `DOWNBEAT_UNRELIABLE` | downbeat | yellow | Downbeats too few or irregular: beat 0 = first beat, name gets ? |
| `ANALYSIS_FAILED` | system | red | Analysis failed 3 times; inserted unwarped as ?? BPM · ?? key ! |
| `ANALYZER_UNAVAILABLE` | system | red | Analysis of an existing Live clip failed; clip only gets a ? prefix |
| `REGION_SPANS_TRACKS` | system | red | The marked region crosses a track change |
| `SILENT_INPUT` | system | red | Under 1 s of non-silent audio in the segment |
| `SILENT_CAPTURE` | system | red | The capture is digital silence (muted tab or peak 0); never analysed |
| `UNSAVED_CLIP` | system | red | The Live clip has no file path (not saved) |
| `INSERT_FAILED` | system | red | The device could not insert the clip |
| `WARP_FAILED` | system | red | The device could not write the warp markers |
| `CAPTURE_DROPOUTS` | system | yellow | The capture dropped audio quanta |
| `TIMELINE_MISSING` | system | yellow | No track timeline: segmentation used silence only |
| `WARP_FALLBACK` | system | yellow | Clip was trimmed to the anchor (clip_mode=aligned) |
| `ALERT_FAILED` | system | info | The macOS notification could not be shown (level unchanged) |

§4.4 of the spec used `EST_DISAGREE_META_RESOLVED`; Amendment M4 renamed it (`META_RESOLVED` for BPM,
`KEY_META_RESOLVED` for key). The old name is never emitted.
