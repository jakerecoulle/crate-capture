# F5 plan: pure scoring (fusion, levels, names, warp, audit)

Stories #20 (fusion + level rules), #21 (naming, warp, audit). Branch `team/f5-scoring`.

## Files (all owned by F5)

| File | Contents |
|---|---|
| `service/src/crate_capture/thresholds.toml` | every constant, one key per line, `version`, `calibrated` |
| `scoring/thresholds.py` | `Thresholds` (frozen dataclass), `load_thresholds(path=None)`, `parse_thresholds(text)`; strict: missing/extra/mistyped key → `ThresholdsError`. Only module that touches files |
| `scoring/keys.py` | `Key(tonic, mode)`, `parse_key(str) -> Key \| None` (tolerant: `C#`, `Dm`, `D min`, `Bb major`…), canonical `key_name`, `short_name` (`F# min`) |
| `scoring/agree.py` | `bpm_rel(a,b,tol)`, `key_rel(a,b)`, `meta_agrees(x, meta, rel, abs)` |
| `scoring/fuse.py` | `fuse_bpm(...) -> BpmFusion`, `fuse_key(...) -> KeyFusion` (value, source, A, m, candidates, runner-up, flags) |
| `scoring/rules.py` | `bpm_level`, `key_level`, `downbeat_level`, `system_level`, `clip_level`; reason registry `REASONS` (code → dimension, severity) |
| `scoring/naming.py` | `fmt_bpm`, `clip_name(...)`, `track_name(...)`, `failure_clip_name(...)` |
| `scoring/warp.py` | `warp_markers(A, m, anchor_s, clip_len_s, beats_per_bar, lsfit, beats, drift_severe)` |
| `scoring/audit.py` | `is_audit(level, calibrating, capture_id, modulus)` |
| `scoring/score.py` + `__init__.py` | `score(signals, ctx, thresholds) -> result/1 dict`; `failure_result(reason, ctx, thresholds, original_name=None)` |
| `tests/unit/scoring/**` | table tests, hypothesis properties, coverage guard, schema validation |
| `docs/confidence.md` | the reason registry table + rule summary (canonical) |

## Data flow

`signals/1` (validated against the schema + finite check) + `ScoreContext{capture_id, clip_len_s, track info, system_reasons, segment, analyzer_version}` →
fuse → per-dimension rules → clip level = worst → naming, warp, audit → `result/1` (validated in tests).

## Interpretations (flag to leader)

1. **M4 tolerance.** "Metadata agrees" (4 % or ±0.5 BPM) is used only for M4 resolution and the `EST_DISAGREE` red test. Fusion rule 1 (`value = t_meta`) and B-G7 keep 2 %: a 4 % meta value next to a green would be a silent error.
2. **M4 BPM.** Meta agrees with ES but not with A ⇒ `value = t_meta` (source samplette), `META_RESOLVED`; `m` from `value` vs `A` at the meta tolerance; non-octave ⇒ red `ESTIMATOR_CONFLICT`, warp at `m=1` (the measured beats). Consequence: BT 34.3/ES 101.7/meta 101.7 and BT 120/ES 80/meta 80 are **red** (test plan R03/R04 boundaries pre-date M4).
3. **Names.** §4.4's `EST_DISAGREE_META_RESOLVED` is emitted as `META_RESOLVED` (BPM) / `KEY_META_RESOLVED` (key). When M4 fires, it replaces `META_DISAGREE` for B-G7/K-G5.
4. **Name runner-up** = first candidate not `same` as `warp_bpm` (equals the spec rule except in `ESTIMATOR_CONFLICT`, where it shows the meta value).
5. **Naming is per dimension**: key part gets `?` only if key is non-green; BPM part gets `?` if BPM or downbeat is non-green; then ` ?` if clip non-green and no `?` yet; then ` !` if system red.
6. **Red lists all failures**: a red dimension lists red reasons first, then the failed yellow conditions.
7. `SILENT_INPUT` (system red) is derived from `active_s < 1` in the scorer; `REGION_SPANS_TRACKS`, `CAPTURE_DROPOUTS`, `TIMELINE_MISSING` from `signals.health`. Other system codes come from the caller (`ctx.system_reasons`), checked against the registry.
8. `sk_vote` null (single window, <20 s) ⇒ `KEY_SINGLE_WINDOW`; `sk_margin` null ⇒ `LOW_MARGIN`; `drift`/`c_es` null ⇒ the condition fails.
9. Downbeat anchor: green ⇒ `signals.downbeat.anchor_s`; otherwise first beat ≥ 0 from `beats_clip_s` (fallback `anchor_s`). `beats_per_bar` = `spacing_mode` if green else 4.
10. Warp (leader's Live 12.4.16 rule, supersedes §4.5's `k` whole bars): first marker `(0, anchor)`, last marker at the **end of clip.wav**, beat time extrapolated at `60/A` (`(clip_len − anchor)·m/P`). DRIFT_SEVERE: anchor, each measured beat after it, then the end marker. So the tempo always equals `warp_bpm` and no audio follows the last marker. Anchor within 1 ms of the end ⇒ `warp.mode = none`.
11. Track name: `Artist – Title`; one of them alone ⇒ that one; else `YouTube <id>`; else `Capture HH:MM` (caller passes the local `HH:MM`, pure). Whitespace collapsed, capped at 100 chars.
12. Failure result (T17/m5): `?? BPM · ?? key !`, or `? <original>` for `/analyze`; `warp.mode = none`.

## Tests

- `test_agree.py`: B01–B10 boundaries, all 24 relative pairs, enharmonics.
- `test_fuse.py`: F01–F26 branches, M4 T18/T19.
- `test_rules_table.py`: one row per reason code (Y/R/Z/ZR/D/S), boundary pairs, T1–T3, T5–T7, T10.
- `test_naming.py`, `test_warp.py` (W01–W17, 1 ms), `test_audit.py` (A01–A09).
- `test_properties.py` (hypothesis): T11 (meta never makes green), T12, V14–V17, V22, V24 independent oracle, schema validity of every result.
- `test_registry.py`: every emitted code ∈ `docs/confidence.md`, every registry code has a table row, purity AST scan, thresholds strictness.

## Bench

Score 10 000 random signals and the contract examples; time per call, schema-valid share, level distribution; record in `bench.md`.

## Changes after review (leader rulings and the user's rule, 2026-12-21)

- B1: `warp.mode = none` is never green: BPM red `WARP_UNAVAILABLE` (anchor at or past the clip end, clip length ≤ 0 or NaN, no tempo).
- M1: NaN or infinity in any signal → `failure_result("INVALID_SIGNALS")` (red, `?? BPM · ?? key !`), checked before and independent of `validate`.
- M2: a non-octave BT/ES split is red `ESTIMATOR_CONFLICT` unless metadata agrees with BT (4 % / ±0.5); then yellow `EST_DISAGREE`, value = A. `EST_DISAGREE` is yellow for BPM and red for key, so registry severity is now per dimension.
- User: fused BPM in [70, 95] (`octave_risk_low/high`) → yellow `OCTAVE_AMBIGUOUS`, even when everything agrees; the name shows the double (`85.7 BPM? (171.4)`); warp unchanged.
- The test baseline moved from 87 to 120 BPM (87 is in the band now).
