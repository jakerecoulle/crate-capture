# F1 quality: base CI (team/f1-ci, PR #86)

Date 2026-12-21. Head 0dddd05. Verdict: **PASS** (R8 status after F1: built/tested for the PR unit-test half; golden gate stays with F11).

## Evidence (re-run by quality)
- `gh pr checks 86`: ci-ok, contracts, device, plist-lint, service, changes pass; extension and capture-e2e skipped (components not on this branch, by design). Run 50741072203 is on head 0dddd05.
- Forced-skip run 50740680072: ci-ok red as intended.
- Local: `scripts/ci/test_ci_ok.py` cases pass; ajv cross-check 11 schemas / 71 examples; plist self-test ok (good valid, two bad rejected).
- Review: APPROVE, both majors fixed (`--grep-invert @local-only`, CI_AUDIO_EXACT guard; needed-but-skipped job turns ci-ok red). Bench recorded.

## DoD
| Item | Status |
|---|---|
| 1 AC met | met: path-filtered jobs, <8 min (1 m 01 s to 2 m 25 s), failing test turns ci-ok red (runs 50739625924, 50740680072) |
| 2 tests pass locally and in CI | met |
| 3 bench | met (bench.md) |
| 4 peer review | met (review.md) |
| 5 assurance | pending, runs in parallel; not a block here. Leader must see it before merge |
| 6 docs | no README/setup change needed; branch protection fallback is documented in bench.md and charter log |
| 7 no open blocker/major | met; minors 3-8 in review.md are not yet in followups.md (see gaps) |
| 8 traceability | R8 row should read: PR unit-test CI built and tested; merge-blocking is rule-based, not enforced |

## R8 gaps
1. **Merge gate is not technical.** Branch protection returns 403 (#83), so "failing-test PR blocked" (traceability m10) is only the leader's merge rule: never merge unless `gh pr checks` shows ci-ok green. Charter log accepts this; R8 must be recorded as "tested, not enforced". Leader should not merge F1 on any red or pending ci-ok.
2. **Golden-set accuracy and calibration gate is not in F1.** Owned by F11 (golden.yml, M3/Q7 regression gates); R8 stays partial until F11. capture-e2e also reaches R8 only after F3/F2 land.
3. **Extension, capture-e2e and device jobs are unproven on this branch's own PR** (skipped). They were exercised only in TEMP runs (50739219733, 50739625924) that were dropped. First F2/F3 PR must be checked to confirm they run.
4. **Follow-ups not logged.** Review minors 3-8 (contract-consumer check only warns; CRATE_CI guard for S-KEY weights; plist-lint passes if template renamed; Playwright cache; docs-only PR path unverified on GitHub; `!cancelled()`) are not in `.team/followups.md`. Log them with ids before release check.
5. **2 F3 e2e tests fail on the runner** (lossless correlation, `--mute-audio`); F3 must tag `@local-only`, or capture-e2e goes red. R2 is then "tested (local)" per M2.
6. `PYTEST_MAX_SKIPS=0` will need raising when a feature adds a legitimate skipif.

None of these block F1.

**PASS**
