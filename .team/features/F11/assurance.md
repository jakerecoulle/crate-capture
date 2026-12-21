# F11 assurance: golden harness + gate

Date 2026-12-21. Branch `team/f11-golden` @ 1be59b0, tested on a throwaway merge with main @ aa26fbc
(one trivial conflict in `service/tests/unit/estimators/test_real_models.py`: both sides made the same fixture fix;
took main's. The branch still needs a real merge of main before it lands).
Real audio: GiantSteps Key previews, read-only. Scratch outputs were in a temp dir; nothing under the data dir was written.

## Verdict: SHIP WITH FOLLOW-UPS

No blocker. The gate fails loudly on every attack that does not also forge the corpus hash. The two Majors are
about the forged/re-hashed path and its advisory-only sign-off. Fix or record them before relying on the gate as the R1 verdict.

## Results

| # | Case | Result | Evidence |
|---|---|---|---|
| 1 | Existing suites on merge | pass | `CRATE_CI=1 pytest -m "not slow and not mac"`: 872 passed, 22 deselected; `ruff check` clean; `make golden`-equivalent eval exit 0 PROVISIONAL |
| 2 | Fresh slice on real audio (60 GiantSteps clips, full F4 pipeline) | pass | stamp equals pinned stamp (incl. `estimators_code=803d058e04686421`); signals identical to the older bench snapshots on 60/60 clips |
| 3 | F4 -> F5 -> gate on that slice as gold (17-clip clean corpus + 11 wrong non-greens, accepted) | pass | G1..G7 PASS, PROVISIONAL (7 gold greens), exit 0 |
| 4 | Bench wrong-green rates reproduced | pass | on all 600 stored snapshots: key 20/299 = **6.7%** (CP95 up 9.6%), BPM 1/244 = **0.4%** (1.9%), clip 8/115 = 7.0%. Matches bench.md exactly. Caveat: see C3 |
| 5 | Attack: inject wrong-green, no accept | pass (loud) | exit 2 `BASELINE_MISMATCH` |
| 6 | Attack: ...`accept` without force | pass (loud) | `refused: pass --force-with-reason`, exit 1 |
| 7 | Attack: ...hand-rewrite BASELINE.sha256 only | pass (loud) | `G2 FAIL (1 newly wrong-green)`, exit 1 |
| 8 | Attack: ...`accept --force-with-reason` | by design passes | records the clip in `changes`; PROVISIONAL exit 0 (warning names it) |
| 9 | Attack: drop 5 labels | pass (loud) | no rehash: exit 2; rehashed: G7 FAIL only because accuracy moved (luck, see C1) |
| 10 | Attack: drop ALL labels, rehash | **fail (silent)** | exit 0, PROVISIONAL, no warning that 17 baseline-labelled clips lost labels (C1) |
| 11 | Attack: labels.csv deleted | pass (loud) | exit 2 "an empty corpus is a header-only file" |
| 12 | Attack: duplicate clip (same id+stamp; same audio under 5 ids; conflicting label rows) | pass | exit 2 duplicate clip_id+stamp; sha dedupe warns, worst case kept, count unchanged; conflicting labels warn "latest wins" |
| 13 | Attack: tamper baseline accuracy, self-sha fixed, corpus sha stale | pass (loud) | exit 2 |
| 14 | Attack: ...and corpus sha recomputed | **fail (silent)** | exit 0: lowered baseline accuracy hides a regression (C2) |
| 15 | Attack: add `wrong_green` id to baseline, no `changes` entry, all rehashed | pass (loud) | exit 2 "no accept --force-with-reason entry" |
| 16 | Attack: full forgery (forged `changes` reason + all hashes) | passes (C2) | exit 0 PROVISIONAL; only ci-ok `::warning::` |
| 17 | Attack: stale snapshots (essentia version, one stale `estimators_code`, missing stamp key) | pass (loud) | exit 2 `STALE_SNAPSHOTS`, names clips |
| 18 | Attack: ci-ok with golden skipped / failure / cancelled / dropped from needs | pass (loud) | each prints `::error::golden: ...`; `test_ci_ok.py` ok |
| 19 | Attack: `--thresholds mutant_thresholds.toml` | pass (loud) | G2 FAIL (3 newly wrong-green), G5 FAIL, exit 1 |
| 20 | Attack: relax packaged `thresholds.toml` in place, version not bumped | pass (loud) | G2 FAIL + G5 FAIL, exit 1, plus warning "7 clips score differently at the same version" |
| 21 | Attack: edit `[estimators.*]` knob | pass (loud) | exit 2 STALE_SNAPSHOTS |
| 22 | CI never loads S-KEY weights or audio | pass | audit-hook run of `eval` under `CRATE_CI=1`: no weight/audio file opened (only `models/manifest.toml`); `torch`, `essentia`, `beat_this` not imported. `snapshot` refused with `CRATE_CI=1`. golden.yml and the service job set `CRATE_CI=1` |
| 23 | Proposed key `margin_min=0.5`, held-out half | see below | |

### Case 23: key margin_min = 0.5 (476 key-labelled GiantSteps clips, split by sha256(clip_id) parity)

Margin was swept on half A; the first value at or under 5% on A is 0.5 (A: 4.6%). B was never used for choosing.

| set | margin_min | n | green (yield) | wrong-green | rate | CP95 upper |
|---|---|---|---|---|---|---|
| B held-out | 0.08 (prod) | 236 | 152 (64.4%) | 8 | 5.3% | 9.3% |
| **B held-out** | **0.5** | 236 | **109 (46.2%)** | **2** | **1.8%** | **5.7%** |
| A tuning | 0.5 | 240 | 109 (45.4%) | 5 | 4.6% | 9.4% |
| all | 0.08 | 476 | 299 (62.8%) | 20 | 6.7% | 9.6% |
| all | 0.5 | 476 | 218 (45.8%) | 7 | 3.2% | 5.9% |

Reading: 0.5 meets "wrong-green <= 5%" on the held-out half by point estimate (1.8%) and in-sample (3.2%), at the cost
of about 18 points of green yield (64% -> 46%). The CP95 upper bound is still above 5% (5.7% held-out, 5.9% all), so it
does not yet prove <= 5%; 0.6 gives 4.9% upper in-sample at 39% yield. Caveats: EDM only, Beatport-derived labels, n = 236.
Not applied (key tuning stays an F5 change; `thresholds.toml` was restored).

## Concerns

| # | Sev | Failure scenario | Evidence | Owner |
|---|---|---|---|---|
| C1 | Major | Gold labels deleted from `labels.csv` plus a re-run `BASELINE.sha256` pass silently: exit 0, no warning. The gate has no "labelled in baseline, unlabelled now" check, so evidence (and wrong-greens) can be removed without `accept`. Dropping 5 labels was only caught because G7 accuracy happened to move | cases 9, 10 | F11 dev: G2-style check on baseline `labelled:true` clips that are now unlabelled or missing, exit 1 unless accepted |
| C2 | Major | `BASELINE.sha256` is a self-consistency hash, not a trust anchor. Anyone editing baseline.json can lower accuracy or forge a `changes` reason, re-hash both, and pass. The only barrier is the ci-ok sign-off note, which is `::warning::` and a step summary, and never fails `ci-ok`. Nothing forces a human to look | cases 14, 16; `scripts/ci/ci_ok.py` `sign_off_notes` | leader: make the sign-off blocking (CODEOWNERS on `service/golden/` or ci-ok failing until an approval label is present); otherwise record why not |
| C3 | Minor | bench.md rates come from 600 snapshots that lack `estimators_code` in the stamp, so G1 calls them stale ("600 secondary rows have a stale stamp"). The 60-clip fresh re-extract gave identical signals, so the numbers hold, but the full 600 were not re-extracted (about 30 min) | case 2, 4 | F11 dev: re-run the 600 before quoting the rates as current |
| C4 | Minor | `snapshot` is refused only for `CRATE_CI=1`. With just `CI=true` (GitHub default) it runs the real models. Today every workflow sets `CRATE_CI`, so no live exposure | `snapshot.py:288`; manual run with `CI=true` | F11 dev: also refuse on `CI`/`GITHUB_ACTIONS` |
| C5 | Minor | `eval` imports `crate_capture.estimators.skey` (and soundfile) though it loads no weights or audio. Fine today; a future top-level weight load in that module would break the CI guarantee. Add an import-graph or audit-hook test | case 22 | F11 dev |
| C6 | Minor | Branch is 3 commits behind main with a conflict in `test_real_models.py` (same fix on both sides) | merge output | F11 dev, before landing |
| C7 | Minor | A fresh 60-clip slice has key wrong-green 4/29 = 13.8% (CP95 upper 28.8%), BPM 0/23. Too small to say anything; consistent with the 6.7% pooled rate | fresh_report | none |

Scratch (not committed): `/tmp/scratch/scratchpad/f11out` (fresh slice, attack corpora, scripts).

## Re-check at 5139013 (base-branch comparison + golden-signoff label)

Verdict: **SHIP WITH FOLLOW-UPS**. C1 and C4 are closed. C2 is closed for the gate itself; what is left is who may apply the label.

Method: throwaway worktree, a base commit holding a real 28-label gold corpus (from the fresh GiantSteps slice) with its BASELINE.sha256 counts. Each attack was committed on top, then run three ways: PR with no label (`--base-ref B --require-unchanged`), PR with label (`--base-ref B`), and push to main (`--base-ref HEAD^`).

| Attack | PR no label | PR with label | push |
|---|---|---|---|
| Drop all labels, rehash (honest counts) | exit 2 LABELS_DECREASED + BASELINE_CHANGED | exit 2 LABELS_DECREASED | exit 2 LABELS_DECREASED |
| Drop all labels, rehash with the old counts forged into the file | exit 2 | exit 2 | exit 2 (counts are recomputed, never read from the PR) |
| Drop 5 labels | exit 2 (28 -> 23) | exit 2 | exit 2 |
| Forge baseline accuracy, re-hash everything | exit 2 BASELINE_CHANGED | exit 0 (a human signed off) | exit 0 (HEAD^ has same counts) |
| Delete BASELINE.sha256 | exit 2 | exit 2 | exit 2 |
| Control: unrelated change | exit 0 | exit 0 | exit 0 |

ci_ok with crafted event payloads (corpus changed): no label fails; `golden-signoff` passes; `golden-signoff-not` and `Golden-Signoff` fail; `null` fails. `snapshot` is refused under `CRATE_CI`, `GITHUB_ACTIONS` and `CI`. `test_ci_ok.py` passes.
The label check is enforced twice, in the golden job (`--require-unchanged`) and in ci-ok, so a path-filter miss alone cannot skip it. The label is read from the runner's own event file, not from anything the PR supplies.

Remaining concerns:

| # | Sev | Scenario | Owner |
|---|---|---|---|
| C8 | Minor | The label is not independent sign-off. There is no CODEOWNERS and branch protection requires 0 approvals, and PRs run their own copy of `ci.yml`, `golden.yml` and `ci_ok.py`. A PR can therefore remove the check, or whoever holds the owner token (agents included) can label their own PR. It stops accidents, not a deliberate bypass. Mitigate with CODEOWNERS on `.github/`, `scripts/ci/` and `service/golden/` plus a required review once there is a second reviewer | leader |
| C9 | Minor | LABELS_DECREASED is fatal even with the label, so a legitimately removed bad label has no PR path. The fix is to re-baseline on main by hand | F11 dev (document in the golden README) |
| C10 | Minor | The push check compares only with HEAD^, so a multi-commit direct push to main is checked on its last commit only. PR-based flow is unaffected | none |
| C11 | Info | CI red on this PR is expected: main has no BASELINE.sha256, so it counts as BASELINE_CHANGED and needs the label | leader |
