# F5 review: pure scoring (team/f5-scoring)

Reviewer: peer developer. Date 2026-12-21. Diff `main...HEAD` (4 commits, 22 files).

**Verdict: CHANGES REQUESTED** (one blocker, two majors).

## What I ran

- `uv run --frozen pytest -q tests/unit/scoring`: 318 passed (9.4 s). Whole service `-m "not slow and not mac"`: 481 passed.
- An adversarial script (built on `scoring_build.sig/run`, every result schema-validated). Results:

| Case | Level | Verdict |
|---|---|---|
| BT 87 / ES 174 (octave) | yellow `EST_OCTAVE`, name `87 BPM? (174)` | OK |
| meta 174 vs BT 87 | yellow `META_OCTAVE`, name `174 BPM? (87)`, marker tempo 174.0 | OK |
| es F major vs sk D minor, and k_meta F major | yellow `EST_RELATIVE` / `META_RELATIVE` | OK |
| active_s 29.99 | yellow `AUDIO_SHORT` (BPM and key) | OK |
| downbeat spacing_mode 1, n 2 | yellow, BPM part `87 BPM?`, key part untouched | OK (per-dimension `?`) |
| 120/80/80, 34.3/101.7/101.7 | red `ESTIMATOR_CONFLICT` | OK (charter 2026-12-21) |
| 100/204/208 (M4, tolerance stacking) | yellow, `m=2`, name `200 BPM? (208)` | OK |
| key sk C maj / es F# maj, no meta | red `EST_DISAGREE` | OK |
| unparseable `k_meta` (`E Dorian`, `e`) | `SignalsError` (schema) | OK: never silently absent |
| calibrating, green, id tail `…0000` / `…0001` | audit true / false | OK |
| last marker, grid and DRIFT_SEVERE, clip 0.5/3/22.5 s | `sample_time == clip_len_s` | OK (tail rule) |
| **perfect signals, `clip_len_s` 0.3 (anchor 0.412 past the end)** | **green, `warp.mode = none`** | **BLOCKER** |
| **perfect signals, anchor 5.0, `clip_len_s` 4.0** | **green, `warp.mode = none`** | **BLOCKER** |
| **perfect signals, `clip_len_s` 0** | **green, `warp.mode = none`** | **BLOCKER** |
| **`active_s = NaN`, `score(..., validate=False)`** | **green** | major |
| 120/80/120 (3:2 split, meta sides with BT) | yellow `META_RESOLVED` | major (charter wording) |

## Blocker

**B1. A green clip can ship with no warp, so Live plays it at its own guessed tempo while the name shows ours.**
`service/src/crate_capture/scoring/score.py:186-198` and `scoring/warp.py:62-65`. When the anchor is at or past
the clip end (or `clip_len_s <= 0`), `warp_for` returns `{"mode": "none"}` but nothing touches the level, the
reasons or the name. Scenario: the user marks a 1.5 s one-shot at 87 BPM (a bar is 2.76 s). The analysis
segment is ±60 s around it, so `active_s` is 79 and everything agrees, but the first downbeat ≥ 0 in clip coords
is after the clip end. Result: `87 BPM · D min`, green, no markers. S2 showed that without our second marker
Live's guessed tempo wins, so the warp BPM differs from the name BPM, silently green. This is exactly the
"warp BPM ≠ name BPM" case R1 must never let through.
Fix: when `bf.a is not None` and the warp is `none`, fall back to the first beat ≥ 0 inside the clip (or 0.0)
as the anchor; if still no usable span, add a yellow system reason (`WARP_FALLBACK`, or a new registry code)
so the clip is at most yellow and the name gets `?`. Reject `clip_len_s <= 0` / non-finite in `ScoreContext`
(`ValueError`). Add a test: green signals + clip shorter than the anchor ⇒ never green, or markers present.
The v12 property (`tests/unit/scoring/test_properties.py:179`) only checks the tail rule `if mode == "markers"`;
add `level == "green" ⇒ mode == "markers"` there, and let `clip_len` (line 83) go below the anchor.

## Major

**M1. `validate=False` skips the finiteness check, so NaN scores green.** `scoring/score.py:129-130`.
`active_s < 30` is False for NaN; same for `c_es`, `drift`, `sk_margin`. `validate=False` exists for the bench,
but it is a public keyword on the R1 engine. Always run `_check_finite` (it is cheap; the 90 % cost is
jsonschema), and only make schema validation optional. Add a test with NaN and `validate=False`.

**M2. 3:2 split where metadata sides with Beat This is yellow, not red.** `scoring/rules.py:193-196, 205-206`.
BT 120 / ES 80 / meta 120 (and BT 100 / ES 150 / meta 103.9) give yellow `META_RESOLVED`. The charter
(2026-12-21) says "A 3:2 or other non-octave estimator disagreement … is red ESTIMATOR_CONFLICT"; its examples
only have meta = ES, and §4.4 makes this case yellow. It is not silent (the name has `?`), so I don't block on
it, but the leader should rule on the literal charter text; then add a table row pinning whichever answer wins
(I found none for 120/80/120).

## Minor

- m1. `scoring/rules.py:221-222` plus `:236-237`: BT 100 / ES 150 / meta 103.9 emits both `META_RESOLVED`
  and `META_DISAGREE`, while `bpm.value` is the analysis value (fusion's `meta_resolved` is False). The reason
  says metadata set the value when it didn't. Emit `META_RESOLVED` only when `f.meta_resolved` or meta is
  `same` as `A`; otherwise `META_DISAGREE` alone.
- m2. `scoring/fuse.py:99-102`, `score.py:107-109`: under M4, `bpm.value` (80, or 208) differs from
  `warp_bpm` and the name (120, or 200). Correct per §4.3 (name = warp), but F9/F13/F14 will likely display
  `bpm.value`. Document in `docs/confidence.md` that consumers must show `warp_bpm` (or the clip name).
- m3. `scoring/audit.py:13-17`: a missing or non-hex `capture_id` is never audited, even while calibrating
  (e.g. `/analyze` of an existing Live clip with no id). That lets greens skip the audit sample silently.
  Either require an id when calibrating, or hash the id; at least document it and add a row.
- m4. `scoring/score.py:94-102`: if the downbeat is green but `anchor_s` is null, `_anchor` returns None and
  line 189 sets 0.0, which is not on any beat. Prefer the first beat ≥ 0 as for a yellow downbeat.

## Checked and fine

- Octave/relative never green: v17 property plus T1/T2/T6 rows; I confirmed with near-boundary values.
- Metadata never raises a level except via M4 (v11 is conditioned correctly; M4 never yields green).
- Audio under 30 s never green (T10 and my 29.99 case); downbeat doubt caps at yellow and marks only the BPM part.
- `calibrating = not calibrated`, and `calibrated = false` in `thresholds.toml`; strict loader rejects missing keys.
- Last warp marker at `clip_len_s` in grid and DRIFT_SEVERE modes; marker tempo equals `warp_bpm` (1e-3).
- Registry in `docs/confidence.md` matches `REASONS`; the purity AST scan is a good guard.

## Author response (2026-12-21)

| Item | Status |
|---|---|
| B1 green with no warp | **Fixed** per leader ruling: red `WARP_UNAVAILABLE` on the BPM dimension; name BPM part gets `?`. Tests: one-shot 0.3 s, anchor at the end, length 0, negative and NaN length (`test_warp.py::test_b1_*`, table rows). Property v12 now asserts `mode none ⇒ red + WARP_UNAVAILABLE` with clip lengths down to 0, and the v24 oracle includes the warp condition |
| M1 NaN with `validate=False` | **Fixed** per ruling: non-finite anywhere ⇒ red `INVALID_SIGNALS` result, whatever `validate` says. Hypothesis property injects NaN/±inf into a random numeric leaf; an exhaustive test covers every leaf of the baseline × 3 values × validate on/off |
| M2 120/80/120 | **Fixed** per ruling: yellow `EST_DISAGREE`, value = A; any other non-octave split is red `ESTIMATOR_CONFLICT` (T5 is now `ESTIMATOR_CONFLICT`). Rows pinned for 120/80/120, 120/80/80, 120/80/100, 120/80/none, 100/140/103 and the T5 variants |
| m1 META_RESOLVED without meta setting the value | **Fixed**: `META_RESOLVED` only when M4 set the value (octave case); otherwise `META_DISAGREE` |
| m2 consumers should show `warp_bpm` | **Fixed** (documented in `docs/confidence.md`) |
| m3 no id ⇒ never audited | **Argued + documented**: audit samples captures only; `/analyze` results have no capture id. Covered by `test_a06` |
| m4 green downbeat with null anchor | **Fixed**: falls back to the first beat ≥ 0 |

## Re-review at b044f1e (main merged)

Ran: `uv run --frozen pytest -q -m "not slow and not mac"`: 503 passed. Plus an adversarial script on band edges,
WARP_UNAVAILABLE x OCTAVE_AMBIGUOUS, and the M2 ruling.

**Previous findings:** B1 fixed (anchor past end, clip_len 0/negative/NaN ⇒ red `WARP_UNAVAILABLE`, name gets `?`).
M1 fixed (NaN/inf ⇒ red `INVALID_SIGNALS` even with `validate=False`). M2 fixed per ruling (120/80/none and
120/80/80 red `ESTIMATOR_CONFLICT`; 120/80/120 yellow `EST_DISAGREE`). m1, m2, m3, m4 addressed or documented.
WARP_UNAVAILABLE + OCTAVE_AMBIGUOUS: red, `85.7 BPM? (171.4)`, correct.

**Verdict: CHANGES REQUESTED** (one new blocker, one major).

### Blocker

**RB1. OCTAVE_AMBIGUOUS tests `value`, but the name and the warp use `warp_bpm`.** `scoring/fuse.py:113`.
When Samplette is `same` as A (2 %), value = Samplette while warp_bpm = A. Observed:
BT 94 / ES 94 / meta 95.8 ⇒ **green `94 BPM · D min`**, a tempo inside the 70–95 band shown green, which is
the exact octave error the user's rule exists to catch. (The reverse, A 96 / meta 94.5, goes yellow with a bogus
`(192)`.) Fix: test the band on `warp_bpm` (what the user hears and reads). Add the row
`A 94, meta 95.8 ⇒ yellow OCTAVE_AMBIGUOUS` and a property: `70 ≤ warp_bpm ≤ 95 ⇒ bpm not green`.

### Major

**RM1. The band edges are tested on the raw float, but the name rounds.** `scoring/fuse.py:113` with
`naming.py` `fmt_bpm`. BT=ES=95.03 or 95.05 ⇒ green `95 BPM`; 69.96 ⇒ green `70 BPM`. The clip says 95 and is
green, which visibly contradicts "70–95 is never green". Fix: compare the band against the displayed value
(`float(fmt_bpm(warp_bpm))`), or widen it by `round_tol`; add edge rows 69.95/69.96/95.04/95.05/95.06.

**RM2. `clip_len_s = inf` is green with infinite marker times.** `scoring/warp.py:62` checks `clip_len_s > 0`
but not finiteness, so the end marker is `(inf, inf)`: green, and not valid JSON for the device. Fix: treat
non-finite `clip_len_s` like ≤ 0 (`WARP_UNAVAILABLE`), and add the row.

### Minor

- rm1. `scoring/naming.py:36`: the `2 * warp_bpm` override runs whenever `octave_ambiguous` is set, even when
  the ambiguity came from `value` and not the warp. 120/80/80 is named `120 BPM? (240)`, hiding the real
  alternative 80. It goes away once RB1 tests `warp_bpm`; otherwise apply the override only when warp_bpm is in
  the band.
- rm2. 120/80/80 lists `META_DISAGREE` while `bpm.value` = 80 = Samplette. This is consistent with the
  conflict, but the reason text ("disagrees with the analysis") reads oddly next to a Samplette value. Optional.

## Author response to the re-review (2026-12-21)

| Item | Status |
|---|---|
| Band checked on value only (BT 94 + meta 95.8 green) | **Fixed**: `fuse.py` checks value, `warp_bpm` and `shown_bpm(warp_bpm)` (the name's rounding, shared with `fmt_bpm`). Test `test_octave_band_bt_94_meta_95_8_is_not_green` |
| Rounding edges 69.96, 95.03-95.05 | **Fixed**: edge test, plus a sweep of 69.00-96.00 by 0.01 (x3: no meta, meta ±1.9 %): displayed/value/warp in band ⇒ never green, and outside ⇒ never flagged |
| Non-finite `clip_len_s` | **Fixed**: NaN/±inf in `clip_len_s` or `segment` ⇒ red `INVALID_SIGNALS` (segment dropped). The hypothesis property now injects into signals, clip length and segment |

## Re-review 2 at 9e45292

Ran: `uv run --frozen pytest -q -m "not slow and not mac"`: 516 passed. My own adversarial script, plus a sweep over
68.00–96.99 in 0.01 steps, each with meta absent, ×1.019, ×0.981, ×2 and ×½ (14,500 scored results). Not one
green has a value, a warp_bpm or a shown BPM inside 70–95.

| Case | Result |
|---|---|
| RB1: BT 94 + meta 95.8 | yellow `OCTAVE_AMBIGUOUS`, `94 BPM? (188)`: **fixed** |
| RM1: 69.95 / 69.96 / 95.04 / 95.05 | yellow, named `70 BPM?` / `95 BPM?`; 69.94 and 95.06 green as `69.9` / `95.1`: **fixed** |
| RM2: `clip_len_s` inf / NaN, segment NaN | red `INVALID_SIGNALS`, `?? BPM · ?? key !`: **fixed** |
| m = ½ (A 180, meta 90) and m = 2 (A 47, meta 94) | yellow `OCTAVE_AMBIGUOUS` + `META_OCTAVE` |
| Anchor past the clip end | still red `WARP_UNAVAILABLE` |
| integer `clip_len_s` (22) | green, OK (finite check only rejects float NaN/inf) |

I found no new wrong-green path. Checking the band on any of value, warp or shown BPM can only make the result
more conservative.

**Verdict: APPROVE.**

Remaining minors (not blocking):
- rm1 still open: `scoring/naming.py:36`. 120/80/80 (red) is named `120 BPM? (240)` because value 80 trips the
  band. Apply the `2·warp` override only when warp_bpm or the shown BPM is in the band; otherwise keep the normal
  runner-up (80).
- rm3 (cosmetic): at the edges the double comes from the raw warp, not from the shown number. `70 BPM? (139.9)`
  reads oddly; `2 × shown` would give `(140)`.
