# F4 estimators: quality done-check (2026-12-21)

Branch team/f4-estimators @ dad58fc. Peer review: APPROVE (re-review). Assurance: runs in parallel, `assurance.md` not yet present (not a block here; DoD item 5 stays open for the leader's merge gate).

## Re-run by quality (not trusting summaries)
| Check | Result |
|---|---|
| `CRATE_CI=1 pytest -m "not slow and not mac"` | 321 passed, 1 skipped (real-model test skipped when weights absent) |
| `pytest -m "slow or mac" tests/unit`, real Beat This + vendored S-KEY + Essentia, models fetched sha-checked | 21 passed, 61 s |
| `ruff check` / `ruff format --check` | clean |
| Merge with main | no conflicts (`merge-tree`); main is not an ancestor yet. Main has `signals.notes` in the schema and `CRATE_CI: "1"` in ci.yml, so review follow-ups f1 and the CI half of F1 m4 are closed on main |

## Definition of done
| Item | Status |
|---|---|
| 1 ACs mapped to tests | Met. All 6 F4 ACs (T4 LS BPM, phase jump, windowed S-KEY vote, RSS < 2 GB, warm <= 10 s, fetch + offline) have a passing test or a recorded bench figure (bench.md) |
| 2 Tests pass | Met locally (above). CI run on GitHub not seen by quality: the branch has not been merged with main's CI yet |
| 3 Bench recorded | Met: commands, date, hardware, RSS 1233-1238 MB, warm 3.04 s, 23 fixtures |
| 4 Peer review | Met (APPROVE, M1/M2 fixed and verified) |
| 5 Assurance | Pending (parallel) |
| 6 Docs | Partly: no README change; fetch command and `CRATE_CAPTURE_MODELS_DIR` are documented in bench.md/plan only. Log as follow-up |
| 7 No open blocker/major | Met. Deferred minors m7 (anchor past clip end), m8 (antiphase), m6 (stdout doc) must be in `followups.md` (see gaps) |
| 8 Traceability | Not edited on this branch (avoids a merge conflict on main's matrix). Honest status: R3 estimator part "tested" (synthetic), R1 unchanged "designed"; leader applies on merge |

## R1 (confidence signals): F4 supplies inputs only, and does so honestly
- Every signal F4 emits that F5 scores is present or explicitly null; a failed or implausible estimator gives null plus `notes` (`T_ES_IMPLAUSIBLE`/`T_BT_IMPLAUSIBLE`), never a bogus value (M1 fix, tested including the real-Essentia click-then-silence repro). Silence gives all-null (no model call). Near-silent S-KEY windows do not vote (M2).
- F4 emits no green/yellow/red. It cannot create a silent error alone, but it provides no guard either. The bench shows two cases where both estimators agree and are wrong: click_171.43 reports 85.72/85.71 (half of 171.43) and halftime_170 reports 85.0. With no metadata these would be green and wrong.
- The user's decision A (OCTAVE_AMBIGUOUS cap at yellow in the ~70-95 BPM band, even when estimators agree and metadata agrees with the base) is the mitigation. It is **not in F4's scope and not yet in main** (grep of main finds no `OCTAVE_AMBIGUOUS`). It is a hard dependency of the G5 synthetic gate: if click_171.43 enters the gate and F5 lacks the cap, wrong-but-green is nonzero. The gate fixture set must either include these octave fixtures or document their exclusion.
- Pink noise: S-KEY margin 0.14 and vote 0.6 pass the K-G3/K-G4 numeric tests. Only edma disagreement (fifth) and the BPM nulls prevent green. The test-plan K09 expectation does not hold, so key-green on noise rests on cross-model disagreement. F5/F11 must keep that disagreement rule.
- `KEY_SINGLE_WINDOW`: sk_vote null for < 20 s is implemented and tested; F5 must cap yellow (the Wave 1 clarification).

## R2/R3 accuracy evidence
- **Synthetic (22 fixtures, real models):** BPM within 0.04% for Beat This on all non-octave fixtures; Essentia worst 1.0% (phase-jump fixture). Keys 22/22 exact for both models. Meter 3/4 detected. Phase-jump detected (1 jump). Tempo splice caught by `drift` (0.052 > 0.05), not by the split rule, so test-plan J01 is superseded by the spec rule (documented).
- **Octave:** 2 of 22 fixtures wrong by 2x on both or one estimator (171.43, halftime_170); click_174 gets Beat This 87.01 versus Essentia 174.0 (disagreement, so red/yellow downstream). This is accuracy evidence of a systematic octave weakness, not a failure of F4's spec, which says not to correct octaves.
- **Real data (secondary only, never gated):** GiantSteps 53 labelled of 60: S-KEY exact 72%, edma 58%. "Key-green candidates" 27 with 3 wrong (11%), above the 5% gate. The followups.md entry (major, F5/F11) already records this. The sample is small (n=27 greens < 30) and EDM only, so this is "insufficient evidence", and the tuning belongs to F11.
- No BPM ground truth on real music was run (GiantSteps tempo set unused); R3 BPM accuracy on real audio is **unmeasured**. Add to F11.
- R2/R3 can only reach "tested" (synthetic) until the user-labelled golden set exists. Per DoD they stay not "verified".

## Gaps / follow-ups to log (none blocks F4)
1. (F5, major for R1 gate) Implement OCTAVE_AMBIGUOUS cap with a test on the 171.43 and halftime_170 signal snapshots; confirm in F5's done-check.
2. (F11, major, existing) Key-green tuning, 3/27 wrong on GiantSteps. Also add real-music BPM accuracy (octave class) evidence.
3. (F5/F11) Pink-noise key green depends on model disagreement; add a snapshot of pink_noise to the golden suite as an expected non-green.
4. (minor) m7 anchor_s past clip end, m8 antiphase stereo, m6 "stdout is never IPC" note for F12: confirm these are in followups.md (they appear only in review.md).
5. (minor) F4's params.py thresholds.toml override: main has "Thresholds keys F4/F5" (2c5fe47); verify after merge that the keys load in F5's strict loader.
6. (minor) Docs: add fetch-models and `CRATE_CAPTURE_MODELS_DIR` to the README or setup doc (F15/F6). Also check that the `CRATE_CI=1` guard test passes after merging main's ci.yml.
7. (minor) Beat This weights licence and S-KEY non-commercial weights stay local only; the CRATE_CI guard enforces it.

## Verdict: **PASS**

All F4 ACs are met and re-proven; review approved; no blocker or major open against F4 itself. Conditions on the merge: assurance passes, and CI is green after merging main. R1 and R3 remain "tested" at most (synthetic evidence only).
