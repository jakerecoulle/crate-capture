# F5 assurance: scoring (pure)

Date 2026-12-21. Tested: `team/f5-scoring` @ 328b04e, throwaway merge of main @ dd9084f (clean merge, not committed; main untouched).
Scripts: `.team/features/F5/assurance/` (independent of the author's oracle; `adv.py` needs `service/` venv, `exec.mjs` needs F2's `fake_lom.mjs`).

## Verdict: HOLD (one Major in CI gate, one Major crash). R1 itself held: no wrong green found anywhere.

## Results

| # | Case | Result | Evidence |
|---|---|---|---|
| 1 | Existing suites on the merge: pytest (not slow/mac), ruff check, ruff format, F2 `node --test` | pass, except flake (C1) | 516 passed; ruff clean; node 86/86 |
| 2 | Test plan: reason table, fusion branches, M4 (V18/V19/V21), naming, warp math, audit (216/1000 = 21.6%) | pass | author tables plus my spot checks: 100/204/208 gives yellow META_RESOLVED m=2, warp 200; 100/140/140 red ESTIMATOR_CONFLICT; all 24x24 key_rel pairs match an independent oracle; enharmonics (C#/Db, A#/Bb, Gb/F#) normalise |
| 3 | Random schema-valid signals (incl. `notes`, null t_es/t_bt/meta, bands, splits), ~17k docs | pass except C2 | every result valid result.v1; clip level = worst dimension; colour matches level |
| 4 | R1 green invariants (independent oracle) | pass | green implies: markers, no `?`/`!`, active>=30, beats>=16, rate 1, BT same as ES, meta same as A, key S-KEY==edma, margin>=0.08, outside band |
| 5 | OCTAVE_AMBIGUOUS 70-95 | pass | ~3k docs with value or warp in band: never green, reason present, name shows double. Agreeing estimators and agreeing meta do not lift it. Edges 69.96, 70.0, 94.97, 95.04 yellow; 95.5 green |
| 6 | WARP_UNAVAILABLE | pass | warp none implies red + reason + `?` in name; no tempo gives NO_BEATS + WARP_UNAVAILABLE; anchor at/after clip end gives none |
| 7 | INVALID_SIGNALS | pass | NaN/inf in signals or clip_len gives red, `?? BPM · ?? key !`, warp none, with validation on or off |
| 8 | ESTIMATOR_CONFLICT vs EST_DISAGREE | pass | non-octave split + meta agrees with BT gives yellow EST_DISAGREE value=A (120/80/119); else red ESTIMATOR_CONFLICT (120/80/none, 120/80/80, 34.3/101.7/none); never both |
| 9 | Warp plans valid for F2 | pass except C2 | 3.6k plans (random + 1500 green + 66 from F4) run through F2's `lom.js` in FakeLive: validate null, readback ok, 0 failures. Own invariants: >=2 markers, strictly increasing beat and sample, first marker = anchor, last sample_time = clip_len, tempo first-to-last = warp_bpm. Negative control: a non-increasing plan is rejected INVALID_OPS |
| 10 | F4 signals end to end (23 synthetic fixtures through real models, x3 metadata variants) | pass | all valid signals/1 and result/1, no wrong green. click_171.43 / 174 / halftime_170: yellow OCTAVE_AMBIGUOUS, name `85.7 BPM? (171.4)`. splice red DRIFT_SEVERE. silence red `?? BPM · ?? key !`. short_5 red. Clean fixtures are clip-yellow only because F4's neutral health has timeline_present=false (TIMELINE_MISSING) |
| 11 | Purity | pass | score() deterministic, does not mutate input |

## Concerns

**Major**
- **C1 flaky CI gate.** `test_properties.py::test_v23_swapping_agreeing_estimators_changes_no_level` fails on a fresh Hypothesis DB (2 of 3 runs; e.g. t=95.25, j=-0.0039). The test is wrong, not the scorer: swapping BT/ES changes A across the band edge (95.25 vs 94.88). It passed in review only from a cached example DB. Merge rule needs green CI. Owner: F5 developer (restrict the generator away from band edges, or compare values outside the band).
- **C2 crash and invalid plan on duplicate/near-duplicate beats.** With drift > 5% and `beats_clip_s` containing equal or nearly equal beats (e.g. `[0.412, 1.0, 1.0]`), `score()` raises ZeroDivisionError (`warp.per_beat_markers`, `tail / last_ibi`). Beats 1e-7 apart give markers with equal sample_time and a beat_time of 2e8; F2 rejects it (INVALID_OPS, fails loudly, so R1 holds, but the clip gets no warp). Owner: F5 developer: drop beats closer than ~0.25 beat to the previous kept beat, and fall back to grid markers if fewer than 2 remain.

**Minor**
- C3: `t_es` null with BT present gives `MODEL_FALLBACK` (Beat This is the primary; nothing fell back). Wrong reason, still yellow. Owner F5.
- C4: red `ESTIMATOR_CONFLICT` when meta sides with ES (120/80/80) also emits OCTAVE_AMBIGUOUS because the stored value (80) is in the band, and the name shows `(240)`. Misleading runner-up on a red clip. Owner F5.
- C5: F5 reads `n_windows`, F4 emits `sk_windows`; neither is in signals.v1.json. KEY_SINGLE_WINDOW still fires through `sk_vote` null (F4 nulls it for one window), so no wrong result today. Dead path; align field name or drop. Owner F5/F4 (leader to pick).
- C6: `validate=False` with a structurally broken signals dict raises KeyError rather than a typed error. Never green. Owner F5.
- C7: the octave band covers 70-95 only; a 60-69 BPM track (double 120-138) and 34 BPM are green. Spec-conformant; noting for F11 label tuning.
- C8: `clip_len_s` smaller than the anchor + 1 ms is guarded, but nothing checks `clip_len_s` against `active_s`; a 1 ms span still yields green markers. Unreachable from real captures.

## Author response (2026-12-21)

| # | Status |
|---|---|
| C1 v23 flaky | **Fixed (test)**: when swapping BT/ES moves A across a band edge, the only allowed difference is `OCTAVE_AMBIGUOUS`. Pinned with `@example` (95.25/-0.0039, 69.9/+0.004, 94.97/+0.001). Full suite 3× with a fresh Hypothesis DB: 692/692 each |
| C2 duplicate beats | **Fixed**: beats are filtered (finite), sorted and kept only if ≥ max(¼ beat, 10 ms) after the previous one and before the clip end; no usable beat after the anchor ⇒ no warp, red `WARP_UNAVAILABLE`; no exception path. Grid needs the anchor ≥ 10 ms before the end. `test_f2_plans.py`: hypothesis property (messy beats, drift 0.01/0.06/0.2, lengths 0–60 s) against a mirror of lom.js `validate()` plus readback separability, and ~100 plans run through the real `lom.js` in FakeLive under node: 0 failures |
| C3 MODEL_FALLBACK for missing ES | **Fixed (meaning)**: the reason now reads "one of the two estimators gave nothing" |
| C4 / rm1 / rm3 name suffix | **Fixed**: the double is shown only when the shown tempo is in the band, and it is 2 × the shown number (`70 BPM? (140)`); 120/80/80 shows `(80)` |
| C5 sk_windows | **Fixed**: reads F4's `sk_windows` (falls back to `n_windows`) |
| C6 KeyError with validate=False | **Fixed**: structural errors raise `SignalsError` |
| C7, C8 | Logged in `.team/followups.md` |

## Re-test at 83de6a7 (2026-12-21): SHIP

- Suites: pytest 692 passed x3 on a fresh Hypothesis DB; ruff clean; F2 node 86/86.
- Adversarial suite (7.5k random + 1.5k near-green docs): 0 failures; 0 not-green among 1500 clean docs; every plan (2100) accepted by F2's lom.js, 0 failures.
- C1: fixed (3/3 fresh runs). C2: fixed; duplicate/near-duplicate beats now give strict markers, `[0.5,0.5]` gives red WARP_UNAVAILABLE. No crash.
- 10 ms anchor rule: anchor within 10 ms of clip end gives warp none, red WARP_UNAVAILABLE; never green (asserted over all random docs). A green with a smaller-than-clip anchor gap only arises when clip_len < active_s (C8, logged).
- C3: reason text changed only (still MODEL_FALLBACK when t_es is null); accepted. C4-C6 verified fixed. C7, C8 remain logged Minor.
