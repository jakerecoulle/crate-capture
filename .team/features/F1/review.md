# F1 review: base CI (team/f1-ci, PR #86)

Reviewer: peer developer. Date 2026-12-21. Head reviewed: 364f8b7 (run 50740310557: ci-ok pass, service 34 s, contracts 10 s, plist-lint 12 s; ext/device/e2e skipped with notices).

**Verdict: APPROVE** (no blockers; majors are small and can land before merge or as F2/F3 follow-ups, leader's call).

## What I checked

| Area | Result |
|---|---|
| `ci-ok` gate | `needs` all 7 jobs, `if: always()`; `ci_ok.py` fails on `changes` != success and on any failure/cancelled. Re-ran locally: skipped→0, `changes` skipped→1. Proven red in run 50739625924 (service + device failures) |
| Path filters | `ci` group (`.github/workflows/**`, `scripts/ci/**`) and push/dispatch force all jobs; `contracts/**` fans out to service, extension, device, contracts. No needed job is skippable by a filter for a change in its own component |
| Secrets | None. Only implicit `GITHUB_TOKEN`, `contents: read` + `pull-requests: read` on `changes`; no `pull_request_target`, no `github.event.*` in `run:`; `persist-credentials: false` everywhere |
| S-KEY weights | Not loaded in CI: the only loader test is `@pytest.mark.slow`; the non-slow test only hashes `skey.pt` bytes. `--strict-markers` is on. CI log confirms 2 skey tests ran (sha + import), not the softmax one |
| macOS / $0 | No `macos-*` runner in `ci.yml`; no tag trigger (F18 owns weekly + `v*`, M1) |
| Caching | uv cache keyed on `service/uv.lock`; npm caches keyed on each lockfile; warm run 1 m 01 s vs cold 1 m 08 s. Private repo, PR caches ref-scoped: no poisoning path |
| capture-e2e (M2) | Defined: headed Chromium, xvfb, PulseAudio null sink, artifacts on failure, part of `ci-ok`. Ran on F3 code: 6/8 pass |
| Timing | < 8 min met (2 m 25 s with every job) |

## Findings

### Major

1. **capture-e2e will turn `ci-ok` red on the first F3-related PR.** The bench shows 2 F3 tests fail on the runner (lossless correlation 0.475; `--mute-audio` peak 0.5). The job runs `npm run e2e` unfiltered, so once F3 merges every `extension/**` PR is red until F3 changes its tests. Accepting "lossless is local-only" needs a mechanism, not just a doc line. Fix: agree a tag now, e.g. run `npm run e2e -- --grep-invert @local-only` in `ci.yml`, and tell F3 to tag those two tests (the mute test is also obsolete per the SILENT_CAPTURE clarification). Without it, F1 and F3 merge order produces a red main.
2. **Existence guards can skip a needed job and leave `ci-ok` green.** `has_ext` checks `extension/package.json`, `has_e2e` checks `extension/playwright.config.ts`, `has_dev` checks `device/test`. These are fine in Wave 1 but stay forever: renaming `playwright.config.ts` → `.mts`, or moving device tests, silently skips the job with only a `::notice::`. Failure scenario: F3 renames its Playwright config, capture-e2e never runs again, R2 regressions merge green. Fix: guard on the directory (`[[ -d extension ]]`) and let a missing `package.json`/config fail the job; or add a TODO + issue to drop the guards when F2/F3 merge.

### Minor

3. Contract-consumer presence check only warns (`::warning::`); the AC is "examples in all 3 suites". Flip it to `::error::` once F2/F3 are on main (track as an issue).
4. S-KEY "never in CI" relies solely on the `slow` marker. A cheap belt-and-braces guard: set `CRATE_CI=1` in the service job and have `load_checkpoint` (or a conftest fixture) refuse to load under it, so an unmarked future test fails loudly instead of silently loading non-commercial weights.
5. `plist_lint.py` passes with a notice when the template is absent. If F15 uses another filename, plist-lint passes forever. Add the default path to F15's handover or fail once `scripts/launchd/` exists but the template does not.
6. capture-e2e does not cache Playwright browsers (`~/.cache/ms-playwright`, keyed on the Playwright version); costs ~30-60 s per extension PR. Optional.
7. Docs-only PR path (test plan B04/P07) was only simulated locally. Verify with the first docs-only PR after merge and record it in bench.md.
8. `ci-ok` uses `if: always()`; `!cancelled()` would avoid a spurious red `ci-ok` on superseded (cancelled) runs. Harmless since the newer run reports, cosmetic.

## Not issues

- Branch protection 403 (#83): documented; probe-only script, `--apply` not run. Leader's merge rule is the gate.
- `PYTEST_MAX_SKIPS=0`: intentional (J05); deselected `slow`/`mac` tests are not counted as skips.

## Author response (2026-12-21)

- **Major 1: fixed.** The capture-e2e step runs `npm run e2e -- --grep-invert @local-only`. CI_AUDIO_EXACT is never set, and the step fails if it is set.
- **Major 2: fixed.** The presence guard now checks only the component directory: service/, contracts/, extension/, device/. A missing package.json, config or test fails inside the job. ci_ok.py compares each result with the `changes` outputs, so a job that was needed but was skipped turns ci-ok red. The `test_ci_ok.py` self-test (8 cases) runs in ci-ok.
  - Deliberate failure on GitHub: run 50740680072 forced `if: false` on the device job. ci-ok went red with "device: skipped but its component changed (must run)". The TEMP commit was dropped.
- Minors 3–8: not done in this round; they are left for the leader to triage.
- Clean run after merging main: 50740902698, green in 1 m 00 s (device 86/86, service 163 passed).
