# F1 base CI: assurance (integration test)

Branch team/f1-ci (0dddd05) merged with main 9e760a3 on throwaway branches. Date 2026-12-21.

## Verdict: SHIP WITH FOLLOW-UPS

## Results

| Case | Result | Evidence |
|---|---|---|
| F1-L00 actionlint | pass | 0 findings |
| F1-L09 shellcheck branch_protection.sh | pass | clean |
| F1-L06 no secrets, no pull_request_target, no macos runner, no continue-on-error / `|| true` | pass | grep of ci.yml empty |
| No secrets needed | pass | PRs #87-#89 ran with only the default token (`contents: read`; `pull-requests: read` on `changes`) |
| F1-B03 failing service test turns ci-ok red | pass | PR #87: service fail, ci-ok fail, others pass |
| F1-B03 failing device test (nested test/lom) turns ci-ok red | pass | PR #88: device fail, ci-ok fail |
| F1-K02 `level` dropped from result.v1 `required` turns CI red | pass | PR #89: contracts fail, service fail, ci-ok fail |
| F1-B05 skipped-but-needed job fails ci-ok | pass (local only) | `python3 scripts/ci/test_ci_ok.py` all ok; not provable on GitHub, see M1 |
| F1-P01..P11 path filters trigger only the right jobs | not run on GitHub | see M1; the scope step was only read |
| Extension job and capture-e2e (J10..J16) | not run | `extension/` does not exist on main yet; both report skipped |
| F1-B20 branch protection on free private repo | fail (expected) | `gh api .../branches/main/protection` returns 403 "Upgrade to GitHub Pro or make this repository public" |
| F1-B01..B10 script behavior | not run | script would change repo settings; forbidden here |
| F1-T01 timing | pass | all-job runs finish about 30-40 s per job, well under 8 min |
| Cleanup | done | PRs #87-#89 closed, remote and local assurance branches deleted; main and repo settings untouched |

## Concerns

- **Major M1.** Path-filter and skip behavior cannot be proven by a PR against main: main has no ci.yml, so every PR "changes" `.github/workflows/**`, the `ci` filter fires and all jobs run. Re-test P01..P10 and the skip case with draft PRs after F1 merges (needs a component change that touches only one directory). Owner: assurance, after merge.
- **Major M2.** Branch protection is unavailable (HTTP 403, free private repo, m10). `ci-ok` is not enforceable as a required check, so "a failing test blocks merge" is not satisfied by GitHub. The leader must re-scope this (rule "never merge red", or Pro / public repo). Owner: leader.
- **Minor m1.** Extension and capture-e2e jobs are unexercised until `extension/` lands; the scope step marks them not-needed when the directory is absent, so ci-ok can be green with no extension coverage. Owner: F3 developer.
- **Minor m2.** The contracts job only warns, not fails, when a component has no test reading contracts/examples (C3). Owner: F1 developer.
- **Minor m3.** Cold-cache timing, 5x flake re-runs and cache behavior (T02, T05, J07) not measured.
