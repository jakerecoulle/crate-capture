# F5 test plan: scoring (pure): fusion, levels, names, warp, audit

Epic #19. Stories #20 (F5.1 fusion and level rules with reason-code tables), #21 (F5.2 naming, warp-marker math and audit sampling).
Written from the spec (§3.2 result/1, §4.3 to §4.5, §4.7 T1..T19, §6 F5, Amendments M4, m5, m6) before F5 code. Author: assurance. Date 2026-12-20.
F5 is the R1 engine: it decides green, yellow, red. Everything here is **P0** unless marked.

Legend. Auto: **T** = pytest table test (one row per reason code or branch), **H** = hypothesis property test, **U** = plain unit, **S** = scripted by assurance, **X** = cross-feature check done at integration time.
Test input = a `signals/1` dict (hand-built; no audio, no models), plus optional metadata and a `thresholds.toml`. Output = `result/1` validated against the F0 schema.

## Acceptance criteria mapped to cases

| AC (§6 F5) | Cases |
|---|---|
| One table case per reason code and per fusion branch | F5-Y*, F5-Z*, F5-D*, F5-S*, F5-F* (coverage guard F5-G01) |
| T1..T3, T5..T7, T10..T12 pass | F5-V01..V12 |
| Amendments T18 (BPM) and T19 (key) | F5-V18, F5-V19 |
| Marker math within 1 ms | F5-W01..W16 |
| Audit deterministic and 20% +/- 5% over 1000 ids | F5-A01..A08 |

## A. Coverage guard (prevents a reason code with no test)

| ID | Case | Expected |
|---|---|---|
| F5-G01 | Collect the set of reason codes the scorer can emit (enum or AST scan of `rules.py`) and the set asserted by table tests | Equal. A new code without a test fails the suite |
| F5-G02 | Every table row asserts BOTH the level and the exact reason list (order-insensitive) | Pass |
| F5-G03 | Docs: `docs/confidence.md` lists every code with its meaning; the code set equals the test set | Equal |
| F5-G04 | Reason naming drift: §4.4 uses `EST_DISAGREE_META_RESOLVED`, Amendment M4 uses `META_RESOLVED` / `KEY_META_RESOLVED` / `ESTIMATOR_CONFLICT`. **Ambiguity** F1; assurance accepts either once the leader fixes one list | Single list |

## B. Relations (`agree.py`)

| ID | Case | Expected |
|---|---|---|
| F5-B01 | `bpm_rel` same: 100 vs 101.99 (r-1 = 0.0199) same; 102.01 not same; 98.0 vs 100 | Boundary at 2% both directions |
| F5-B02 | octave: 87 vs 174 same octave; 87 vs 174*1.0201 not octave; 174 vs 87; 87 vs 43.5 | `octave` within 2% |
| F5-B03 | third (x1.5): 120 vs 80; 80 vs 120; 120 vs 81.6 | `third` within tol; else `different` |
| F5-B04 | `different`: 100 vs 133, 100 vs 70 | `different` |
| F5-B05 | `bpm_rel` symmetric where it should be (same, octave, third) and `m` factor derivation direction | Symmetry holds (H) |
| F5-B06 | Zero, negative, NaN, None inputs | Defined result or typed error; never `same` (R1) |
| F5-B07 | `key_rel`: same; relative (C maj <-> A min, Eb maj <-> C min, F# maj <-> D# min); parallel (C maj / C min); fifth (C maj / G maj, C maj / F maj; A min / E min); other | All 24 keys: each relative pair exactly; relative is mutual |
| F5-B08 | Tonic mapping with names: `Db` and `C#`, `Gb` and `F#` inputs from metadata (Samplette may say "C# minor") | Normalised to the canonical names before comparison (otherwise `same` becomes `other`). **Ambiguity** F2: spec lists only flats except F# |
| F5-B09 | Mode strings from Samplette: `D minor`, `D min`, `Dm`, `d`, `D Major`, `Dmaj` | Parsed or `k_meta` treated as absent with a warning, never a crash and never a false `same` |
| F5-B10 | `key_rel` with enharmonic same key (`A# major` vs `Bb major`) | `same` |

## C. Fusion (`fuse.py`)

### C1. BPM fusion branches
| ID | Inputs | Expected |
|---|---|---|
| F5-F01 | BT 85, ES 85, no meta | value 85, source analysis, m 1, `warp_bpm` 85 |
| F5-F02 | BT 85, ES 85, meta 85.5 (same) | value = meta 85.5, source samplette, m 1, `warp_bpm` = A (85) |
| F5-F03 | BT 85, meta 170 (octave) | value 170, source samplette, `m` = 2, `warp_bpm` 170 (= 2*A) |
| F5-F04 | BT 170, meta 85 | value 85, `m` = 0.5, `warp_bpm` 85 |
| F5-F05 | BT 85, meta 128 (different) | value = A 85 source analysis; meta ignored (reason in yellow rules) |
| F5-F06 | BT null, ES 100 | A = ES, reason `MODEL_FALLBACK` |
| F5-F07 | BT null, ES null | no value: `value` null, `?? BPM`, red `NO_BEATS` |
| F5-F08 | BT 100, ES 100, meta 100.5: `warp_bpm` is `m*A`, never `value` (C2) | `warp_bpm` = 100.0, `value` 100.5 |
| F5-F09 | Candidates: `[value, A, t_es, t_meta]` unique at 1%; plus `2A`, `A/2` when any octave relation | Order and uniqueness exact (T1 expects 170 present) |
| F5-F10 | Runner-up = first candidate not `same` as `value`; none -> absent | Correct |
| F5-F11 | Rounding: `warp_bpm` stored unrounded; name rounds | See naming |

### C2. Key fusion branches
| ID | Inputs | Expected |
|---|---|---|
| F5-F20 | sk1 D min, es D min, no meta | value D minor, source analysis |
| F5-F21 | sk1 D min, meta D min | value meta (same), source samplette |
| F5-F22 | sk1 F maj, meta D min (relative) | value = meta (D minor) per fusion text; yellow `META_RELATIVE` |
| F5-F23 | sk1 C maj, meta G maj (fifth) | value = A (C major); `META_DISAGREE` |
| F5-F24 | sk1 null, es_key present | A = es_key, `MODEL_FALLBACK` |
| F5-F25 | both null | `KEY_FAILED` red; `?? key` |
| F5-F26 | Candidates `[value, A, es_key, sk2, k_meta]` unique; runner-up first non-`value` | Correct |

### C3. Amendment M4 (META_RESOLVED)
| ID | Case | Expected |
|---|---|---|
| F5-V18 | **T18 BPM**: metadata agrees with ES but not with A | Value = agreeing pair's value, reason `META_RESOLVED`, level capped yellow; warp uses beats rescaled by the octave factor only; a non-octave disagreement is red `ESTIMATOR_CONFLICT`. **Ambiguity** F3: with tol 2%, `meta == ES`, `ES vs A` octave implies `meta vs A` octave (rule 1 already applies), so the branch is reachable only by tolerance stacking (e.g. A 100, ES 204, meta 208) or as red. Assurance will test: (a) stacked tolerance example -> yellow `META_RESOLVED` with `m=2`; (b) A 100, ES 140, meta 140 -> red `ESTIMATOR_CONFLICT`, no warp markers beyond a safe fallback |
| F5-V19 | **T19 key**: k_meta agrees with `es_key` but not with sk1 (e.g. sk1 C maj, es_key G maj fifth, k_meta G maj) | value G major, `KEY_META_RESOLVED`, yellow. And the red rule `key_rel(sk1,es_key)=other` with `k_meta` equal to neither remains red; equal to one -> yellow, not red |
| F5-V20 | M4 never produces green, at any margin | H |
| F5-V21 | `sk_margin < 0.03` is still red even if metadata resolves it (red rules first) | Red `VERY_LOW_MARGIN` |

## D. BPM level rules (`rules.py`): table of every reason code

Each row is a separate pytest case built from a baseline "perfect green" signals dict, with ONLY the named field changed (so each reason is isolated), plus the boundary pair.

**Baseline green**: `active_s 79`, `n_beats 118`, `t_bt 87.01`, `t_es 86.9`, `c_es 3.5`, `drift 0.006`, `phase_jumps 0`, `playback_rate null`, `t_meta null`, downbeat `n 29, mode 4, share 0.93`, `sk_margin 0.19`, `sk_vote 0.83`, `es_key == sk1`, `dropped_quanta 0`, `timeline_present true`, `region_spans_tracks false`.

| ID | Reason | Change | Level / reasons | Boundary pair |
|---|---|---|---|---|
| F5-Y00 | (none) | baseline | BPM green, `[]` | - |
| F5-Y01 | `AUDIO_SHORT` | `active_s 29.9` | yellow | 30.0 green, 29.99 yellow (T10: never green at 29.9) |
| F5-Y02 | `FEW_BEATS` | `n_beats 15` | yellow | 16 green |
| F5-Y03 | `EST_OCTAVE` | `t_es 174` (BT 87) | yellow (no meta) | BT/ES ratio 2.0 and 1.99 |
| F5-Y04 | `EST_DISAGREE_META_RESOLVED` | BT 100, ES 140 (different), meta 140 | yellow per §4.4 table (M4 may turn it into `META_RESOLVED` or red: see F3) | - |
| F5-Y05 | `MODEL_FALLBACK` | `t_bt null`, ES present | yellow (and `n_beats` conditions) | - |
| F5-Y06 | `LOW_BEAT_CONF` | `c_es 1.49` | yellow | 1.50 green |
| F5-Y07 | `TEMPO_DRIFT` | `drift 0.0201` | yellow | 0.0200 green; `drift null` -> yellow (not green) |
| F5-Y08 | `PHASE_JUMPS` | `phase_jumps 2` | yellow | 1 green |
| F5-Y09 | `META_OCTAVE` | meta 174 vs BT 87 | yellow, value meta | meta 87.5 same -> green |
| F5-Y10 | `META_DISAGREE` | meta 110 vs BT 87 | yellow, value analysis | - |
| F5-Y11 | Multiple failures | `active_s 25` + `drift 0.03` + `c_es 1.0` | yellow with all three reasons (one reason per failed condition) | - |
| F5-Y12 | Green requires ALL conditions: a loop that flips each of B-G1..G7 individually and asserts non-green (7 cases) | None green | - |
| F5-Y13 | B-G8 `playback_rate` 1.0 / null green; 1.25 red; 0.5 red | `PLAYBACK_RATE` red | 1.0 green; 1.0000001? treated 1.0 within 1e-6 (decide) |
| F5-R01 | `TOO_SHORT` | `active_s 9.99` | red | 10.0 -> yellow `AUDIO_SHORT` |
| F5-R02 | `NO_BEATS` | `t_bt null, t_es null` | red, `?? BPM` | - |
| F5-R03 | `EST_DISAGREE` | BT 34.3, ES 101.7 (third? ratio 2.97 -> different), meta null | red (**T5**) | with meta == 101.7 -> yellow, not red |
| F5-R04 | `EST_DISAGREE` third | BT 120, ES 80 | red | meta 80 -> yellow resolved |
| F5-R05 | `DRIFT_SEVERE` | `drift 0.0501` | red | 0.0500 yellow `TEMPO_DRIFT` |
| F5-R06 | `PLAYBACK_RATE` | rate 1.25 | red | - |
| F5-R07 | Red beats yellow: red rule and yellow condition both true | red wins; reasons contain the red reason (and may list yellow ones) | - |
| F5-R08 | Octave disagreement BT/ES with no metadata: yellow `EST_OCTAVE`, never red (red is only third/different) | yellow | - |

## E. Key level rules

| ID | Reason | Change | Level | Boundary |
|---|---|---|---|---|
| F5-Z00 | baseline | - | green | - |
| F5-Z01 | `AUDIO_SHORT` | `active_s 29.9` | yellow | 30 green |
| F5-Z02 | `EST_RELATIVE` | sk1 F maj, es D min | yellow (**T2**; **T6**: margin 0.10 relative still yellow; margin 0.50 still yellow) | - |
| F5-Z03 | `EST_PARALLEL` | sk1 D min, es D maj | yellow | - |
| F5-Z04 | `EST_FIFTH` | sk1 C maj, es G maj | yellow | - |
| F5-Z05 | `EST_DISAGREE_META_RESOLVED` / `KEY_META_RESOLVED` | sk1 C maj, es F# maj (other), meta F# maj | yellow | - |
| F5-Z06 | `MODEL_FALLBACK` | sk null | yellow | - |
| F5-Z07 | `LOW_MARGIN` | `sk_margin 0.0799` | yellow | 0.08 green |
| F5-Z08 | `LOW_VOTE` | `sk_vote 0.599` | yellow | 0.60 green |
| F5-Z09 | `META_RELATIVE` | meta relative of sk1 | yellow | - |
| F5-Z10 | `META_DISAGREE` | meta other key | yellow | meta same -> green |
| F5-Z11 | Green needs all (K-G1..G6 flipped one at a time) | none green | - |
| F5-ZR1 | `TOO_SHORT` | `active_s 9.99` | red | 10 yellow |
| F5-ZR2 | `KEY_FAILED` | both null | red, `?? key` | - |
| F5-ZR3 | `EST_DISAGREE` | `key_rel(sk1,es)=other`, `k_meta` equals neither | red | k_meta equals one -> yellow |
| F5-ZR4 | `VERY_LOW_MARGIN` | `sk_margin 0.0299` | red | 0.03 yellow `LOW_MARGIN` |
| F5-ZR5 | `PLAYBACK_RATE` | 1.25 | red | - |
| F5-ZR6 | Key red when `sk_top` has 1 entry (no runner-up) and margin undefined | Defined (null margin -> not green) | - |

## F. Downbeat and system levels

| ID | Case | Expected |
|---|---|---|
| F5-D01 | `n 3`, mode 4, share 0.8 | green (boundaries inclusive) |
| F5-D02 | `n 2` | yellow `DOWNBEAT_UNRELIABLE` |
| F5-D03 | mode 1 (static harmony, **T7**), mode 2, mode 5 | yellow; anchor = first beat; `beats_per_bar` 4; clip level <= yellow; BPM part gets `?` |
| F5-D04 | share 0.79 | yellow |
| F5-D05 | mode 3 green with `beats_per_bar 3` | green |
| F5-D06 | Downbeat yellow caps the clip at yellow even if BPM and key are green | clip yellow |
| F5-S01 | `ANALYSIS_FAILED`, `REGION_SPANS_TRACKS` (T9), `SILENT_INPUT` (`active_s < 1`), `INSERT_FAILED`, `WARP_FAILED`, `SILENT_CAPTURE`, `ANALYZER_UNAVAILABLE`, `UNSAVED_CLIP` | system red; clip red; each its own case |
| F5-S02 | `CAPTURE_DROPOUTS` (`dropped_quanta 1`), `TIMELINE_MISSING`, `WARP_FALLBACK` | system yellow; clip yellow at best |
| F5-S03 | `ALERT_FAILED` | recorded in reasons, level unchanged |
| F5-S04 | `SILENT_INPUT` vs `TOO_SHORT`: `active_s 0.5` | both fire; clip red; name shows `?? BPM` |
| F5-S05 | **Clip level = worst of BPM, key, downbeat, system** (H over all 4^4... combinations) | exact |

## G. Required regression tests T1..T3, T5..T7, T10..T12 (and T18, T19 above)

| ID | Test | Expected |
|---|---|---|
| F5-V01 | T1: BT 85, ES 170, meta 85 | BPM yellow `EST_OCTAVE`; value 85; candidates include 170; never green |
| F5-V02 | T2: S-KEY F major margin 0.12, edma D minor | key yellow `EST_RELATIVE` |
| F5-V03 | T3: BT 87, ES 174, meta 174 | value 174 source samplette; yellow `EST_OCTAVE` + `META_OCTAVE`; `m=2`; `warp_bpm` 174.0; name `174 BPM? (87)` |
| F5-V05 | T5: BT 34.3, ES 101.7, `c_es 1.10` | red `EST_DISAGREE` |
| F5-V06 | T6: relative key margin 0.10 | yellow |
| F5-V07 | T7: static harmony | downbeat yellow, clip <= yellow, anchor first beat |
| F5-V10 | T10: `active_s 29.9`, all else perfect | never green (BPM and key) |
| F5-V11 | T11 property: for any signals, adding metadata never raises the clip to green, and never raises any dimension to green that was non-green without it. **Ambiguity** F4: the spec says "never raises any level", but M4 turns a red `EST_DISAGREE` into a yellow when metadata matches one estimator, which is an improvement of level. Assurance tests "never produces green" (charter: metadata can lower, never alone raise to green) and records red -> yellow as intended |
| F5-V12 | T12 property: name BPM == `warp_bpm`; non-green clip name contains `?` | See naming |
| F5-V13 | Property: metadata can LOWER: adding a disagreeing meta to a green input gives non-green | H |
| F5-V14 | Property: with identical signals, results are identical (pure, deterministic) and calling twice does not mutate inputs | H |
| F5-V15 | Property: `result` always validates against `result.v1.json` and every level present (R1 G6) | H over arbitrary signals incl. nulls |
| F5-V16 | Property: `level` in `{green, yellow, red}` only; yellow/red implies at least one reason; green implies zero reasons in every dimension (reasons `ALERT_FAILED`-style excepted) | H |
| F5-V17 | Property: relative key and octave BPM relation never green at any numeric margin | H |
| F5-V22 | Property: monotonic: worsening `active_s`, `c_es`, `sk_margin`, `sk_vote` or increasing `drift`, `phase_jumps` never improves the level | H |
| F5-V23 | Property: swapping BT and ES roles when both agree changes nothing | H |
| F5-V24 | Silent-error guard (the R1 spirit): for 10 000 random signals, green implies every green condition in the spec table (an independent re-implementation of §4.4 in the test, written separately from `rules.py`) | H, oracle test |

## H. Naming (`naming.py`), story #21

| ID | Case | Expected |
|---|---|---|
| F5-N01 | Green: BPM 85, D minor | `85 BPM · D min` (middle dot U+00B7 with spaces) |
| F5-N02 | Non-green BPM with runner-up | `85 BPM? (170) · ...` |
| F5-N03 | Non-green BPM without runner-up | `85 BPM?` |
| F5-N04 | Non-green key with runner-up | `D min / F maj?` |
| F5-N05 | Downbeat not green | `?` added to BPM part: `85 BPM? · D min` even if BPM itself is green |
| F5-N06 | No BPM value | `?? BPM`; no key value `?? key`; T17 shape `?? BPM · ?? key !` |
| F5-N07 | System red | name ends ` !` |
| F5-N08 | Clip non-green and name has no `?` (e.g. only `CAPTURE_DROPOUTS` yellow) | ` ?` appended; property: non-green implies `?` in name |
| F5-N09 | Rounding: `warp_bpm` 85.04 -> `85`; 85.05 -> boundary (spec: integer if within 0.05); 85.06 -> `85.1`; 173.96 -> `174`; 87.0049 -> `87` | As spec; document the 0.05 boundary |
| F5-N10 | Name BPM == `warp_bpm` after rounding rules, for all `m` (T12) | Equal |
| F5-N11 | Per-dimension vs clip-level question: BPM green + key yellow: is the BPM part `85 BPM` (no `?`) and key `D min / F maj?`. **Ambiguity** F5 (spec table is by dimension but the "non-green" row reads as clip-level) | Per-dimension assumed |
| F5-N12 | Track name: `Artist – Title` with en dash U+2013 and spaces | Exact |
| F5-N13 | No artist: title only? Spec: `Artist – Title`, else `YouTube <id>`, else `Capture HH:MM`. Artist present, title missing | **Ambiguity** F6: falls to `YouTube <id>`? Assurance records |
| F5-N14 | `Capture HH:MM` from `captured_at` in local time or UTC? | **Ambiguity** F7; pure function must take the timezone as input, no `datetime.now()` |
| F5-N15 | Unicode, very long titles (300 chars), titles containing `·`, `–`, newlines, leading/trailing spaces, emoji | Trimmed/collapsed; no newline in a Live name; length cap documented |
| F5-N16 | Key short names: `C maj`, `Db maj`, `F# min`, `Bb min`; never `Gb` | Exact table for all 24 |
| F5-N17 | m5: analysis failure on a new capture insert: clip `?? BPM · ?? key !`, red; no warp, no rename of anything else. On an existing Live clip (`/analyze`): `? <original name>` prefix only | Both strings exact (F12/F14 consume them) |

## I. Warp markers (`warp.py`), story #21

Marker contract: times relative to the clip file, seconds. `P = 60/A`, `bar = beats_per_bar*P`, `k = max(1, floor((clip_len - anchor)/bar))`; markers `(0, anchor)` and `(beats_per_bar*k*m, anchor + k*bar)`.

| ID | Case | Expected |
|---|---|---|
| F5-W01 | A 120, anchor 0.25, clip 16.75 s, 4/4 | `k = 8`; markers `(0, 0.25)`, `(32, 16.25)` |
| F5-W02 | A 93, anchor 0.5, clip 21.645 s | `bar = 2.5806`, `k = 8`; second `(32, 0.5 + 20.645)` within 1 ms |
| F5-W03 | **Effective tempo invariant**: `(beat2-beat1)/(sample2-sample1)*60 == warp_bpm` within 0.1% for A in 70..190, m in {0.5, 1, 2}, bars 3 or 4 (H) | Holds. This is the S2 failure mode (Live's guessed tempo) |
| F5-W04 | `m = 2` (T3): A 87, `warp_bpm` 174; second marker beat_time `4*k*2` | Tempo 174 |
| F5-W05 | `m = 0.5`, 3/4 bars: beat time `3*k*0.5` fractional | Accepted by schema (float) |
| F5-W06 | Clip shorter than anchor + one bar | Second marker `(m, anchor + P)` |
| F5-W07 | Clip exactly anchor + one bar | `k = 1`; boundary |
| F5-W08 | `k` large (clip 120 s at 70 BPM) | Last marker inside the clip (second time <= clip_len) |
| F5-W09 | Anchor from the first downbeat when green; first beat when downbeat yellow (T7) | Correct anchor |
| F5-W10 | Anchor > 0.25 s (audio before beat 0 allowed, S2): `sample_time` not clamped | Value kept |
| F5-W11 | Second time predicted by the LS fit of the piece holding the anchor (not `60/value`, C2): drift-free fixture with LS period 0.3% off `60/t_bt`; markers follow the fit | Within 1 ms of the fit prediction |
| F5-W12 | `DRIFT_SEVERE`: one marker per measured beat `(j*m, b_j)` | Count = number of beats; ascending; beat times integer * m |
| F5-W13 | Marker pair always >= 2 and strictly increasing in both coordinates | H |
| F5-W14 | `clip_mode` is always `region`; `aligned` never emitted (S2: not needed); `clip_aligned.wav` never referenced | Assert |
| F5-W15 | No beats (red `NO_BEATS`, `ANALYSIS_FAILED`, `ANALYZER_UNAVAILABLE`): no markers, no warp mode `markers`. **Ambiguity** F8: `result.warp.mode` enum has only `markers` in the example; what is the "no warp" shape the device/F8 expects | Documented |
| F5-W16 | `ESTIMATOR_CONFLICT` red: no markers or a safe fallback; the clip is still inserted red | Documented |
| F5-W17 | Marker numeric precision: floats rounded to 1e-6 s (readback tolerates 1e-6 beat / 2 ms) | Round-trips through JSON without changing by more than 1e-6 |
| F5-W18 | Cross-feature (F2): the F5 markers for the S2 fixtures (120 BPM lead 0.25 s; 93 BPM lead 0.5 s) equal the markers the F2 self-test uses | Same numbers |

## J. Audit and calibrating

| ID | Case | Expected |
|---|---|---|
| F5-A01 | `audit = green and calibrating and int(capture_id[-4:],16) % 5 == 0` | Truth table 2x2x2 |
| F5-A02 | Yellow or red clip never `audit` | False |
| F5-A03 | `calibrated = true` in thresholds: `audit` false, `calibrating` false | True |
| F5-A04 | 1000 UUIDv7 ids with random tails | Audit share in [15%, 25%] |
| F5-A05 | Deterministic: same id, same answer, any process | Equal |
| F5-A06 | Non-hex tail (`capture_id[-4:] = "zzzz"`, or short id, or id from `/analyze` with a request id) | No crash; defined (not audited, logged) |
| F5-A07 | Audit does not change the clip level or colour (stays green) | Green |
| F5-A08 | `calibrating = not thresholds.calibrated` | Exact |
| F5-A09 | Sequential ids: UUIDv7 time-ordered ids generated within one ms must not all land on one residue (the modulus uses the random tail; see F3-U73) | 20% +/- 5% |

## K. Thresholds and purity

| ID | Case | Expected |
|---|---|---|
| F5-T01 | All constants come from `thresholds.toml` (no duplicates hard-coded in `rules.py`): mutate each knob and see the boundary move | Table of 12 knobs, each moves its boundary |
| F5-T02 | Scorer accepts an alternate thresholds file (F11 mutation test uses `mutant_thresholds.toml` "accept everything") | Works; output stamped with that `thresholds` version |
| F5-T03 | `analyzer_version.thresholds` equals the file's `version` | Equal |
| F5-T04 | Missing or malformed key in thresholds.toml | Loud error at load; no silent default (R1: a missing `drift_max` must not become infinity) |
| F5-T05 | Purity: module imports no `os`, `time`, `random`, `socket`, `subprocess`, `pathlib` I/O; no `datetime.now`, `uuid4` (AST scan) | Clean |
| F5-T06 | `calibrated` flag toggle alone does not change levels | Same levels |
| F5-T07 | Knobs only `c_es_min`, `drift_max`, `margin_min` are tunable while n < 150 (docs) | Documented |

## L. Negative and robustness

| ID | Case | Expected |
|---|---|---|
| F5-X01 | Signals dict missing a required field (`active_s` absent) | Raises a typed error or returns red `ANALYSIS_FAILED`; never green and never silently defaults (R1) |
| F5-X02 | Field present with wrong type (`"85"` string, NaN, inf) | Same as X01 |
| F5-X03 | Negative `active_s`, `n_beats`, `c_es` > 5.32, `sk_margin` > 1 | Defined (clamp+log or reject) |
| F5-X04 | `sk_top` empty, 1 entry, 3 entries | Defined; not green when margin unknown |
| F5-X05 | `t_meta` zero / negative / 1000 BPM; `k_meta` empty string / garbage | Treated as absent with a warning; never green-raising |
| F5-X06 | `playback_rate` as string `"1.0"` | Rejected or parsed; documented |
| F5-X07 | Huge `beats_clip_s` list (10 000) with `DRIFT_SEVERE` | Completes < 1 s |
| F5-X08 | Unknown fields in signals ignored | Pass |
| F5-X09 | Signals from schema v1 only; `signals/2` | Rejected |

## M. R1 summary for F5 (assurance gate: all must hold)

1. No path emits a level-less value (V15). 2. Octave and relative disagreements are never green (V17, Y03, Z02). 3. Metadata alone never produces green (V11). 4. `active_s < 30` is never green (V10). 5. Green is exactly the conjunction of spec conditions, checked by an independent oracle (V24). 6. Name has `?` iff non-green and BPM name == warp BPM (V12, N10). 7. Warp tempo equals the name tempo (W03). 8. Null signals are never defaulted to passing values (Y07, X01).

## N. Ambiguities and spec gaps

- **F1.** Reason-code names: `EST_DISAGREE_META_RESOLVED` (§4.4) vs `META_RESOLVED`, `KEY_META_RESOLVED`, `ESTIMATOR_CONFLICT` (M4).
- **F2.** Key spelling normalisation for metadata (`C#`, `Gb`, `Dm`).
- **F3.** M4 BPM branch is nearly unreachable at 2% tolerance (see V18); give a numeric example.
- **F4.** T11 wording ("never raises any level") contradicts M4 (red to yellow). Intended meaning is "never to green".
- **F5.** Name key part when only BPM is non-green (per dimension vs per clip).
- **F6.** Track name when only artist or only title exists. **F7.** Timezone of `Capture HH:MM`.
- **F8.** `result.warp` shape when there is no warp (failure, `NO_BEATS`, `ESTIMATOR_CONFLICT`); the F0 schema example only has `mode: markers`.
- **F9.** T18/T19 are named in Amendment M4 but assigned to no feature; assurance put them in F5.
- **F10.** `playback_rate` tolerance around 1.0 and who supplies it (see F3 X5).

## O. Counts

Table rows (pytest parametrized): BPM 22, key 20, downbeat/system 12, fusion 20, naming 17, warp 18, audit 9, thresholds 7, negative 9, relations 10 = about 144 cases; plus 10 hypothesis properties (V11..V24, 14 listed) and 4 guard tests. Total about 160.
