# F1 test plan: base CI (per-component PR checks)

Epic #4. Stories #5 (F1.1 path-filtered CI jobs), #6 (F1.2 required checks and branch-protection script), #83 (F1.F m10: does branch protection on the free private repo support required checks).
Written from the spec (§6 F1, §7 CI cost, Amendments M1, M2, B-notes) before F1 code. Author: assurance. Date 2026-12-20.
Repo: `jakerecoulle/crate-capture` (private). The workflow can only be exercised on GitHub, so most cases are **G** = throwaway PR/branch on GitHub (leader authorizes pushes and Actions; assurance never touches `main` protection by hand). **L** = local lint (`actionlint`, YAML parse). **S** = scripted.
Priority: **P0** = a green CI could hide a broken R1 path, **P1** = merge protection, **P2** = polish.

## Acceptance criteria mapped to cases

| AC (§6 F1) | Cases |
|---|---|
| Path-filtered jobs: service (ruff check + format check, pytest `-m "not slow and not mac"`) | F1-P01..P06, F1-J01..J05 |
| extension (tsc, vitest, `wxt build`, `wxt zip` artifact) | F1-J10..J15 |
| device (Node 22 `node --test`) | F1-J20..J23 |
| contracts (examples in all 3 suites) | F1-K01..K06 |
| plist lint (`plistlib` on the rendered template) | F1-L01..L03 |
| PR green in < 8 min | F1-T01..T03 |
| A deliberately failing test blocks merge (required checks via `gh api`) | F1-B01..B10 |
| m10: protection on free private repo | F1-B20..B23 |

## A. Static checks of the workflow files (L, runs without GitHub)

| ID | Case | Expected | Pri |
|---|---|---|---|
| F1-L00 | `actionlint .github/workflows/ci.yml` | 0 findings | P1 |
| F1-L01 | Plist lint step: `plistlib.load` on the rendered `com.cratecapture.service.plist.tmpl`. **Ambiguity** C1: the template belongs to F15 (wave 3) and does not exist in wave 1 | The step must not fail on "file not found" and must not silently pass forever: either skip with a visible notice until F15, or lint a fixture plist | P1 |
| F1-L02 | Plist lint negative: a malformed plist (unclosed tag, missing `Label`) | Step fails | P1 |
| F1-L03 | Rendering: `${HOME}`-style placeholders substituted with a temp HOME before parse | Pass | P2 |
| F1-L04 | Workflow `permissions:` is `contents: read` at top level; no job asks for `write` unless justified | True | P1 |
| F1-L05 | Third-party actions pinned to a major tag or SHA; no `@main` / `@master` | True | P2 |
| F1-L06 | No secrets referenced; no `pull_request_target`; no `${{ github.event.* }}` interpolated into `run:` (script injection) | True | P1 |
| F1-L07 | `concurrency` group cancels superseded runs of the same PR; does not cancel runs on `main` | True | P2 |
| F1-L08 | Timeouts set per job (`timeout-minutes`), so a hung job cannot burn the free minutes budget | Present, <= 15 | P2 |
| F1-L09 | `scripts/ci/branch_protection.sh` passes `shellcheck`; `set -euo pipefail`; refuses to run without `gh auth` | Pass | P2 |

## B. Branch protection and required checks (stories #6, #83)

| ID | Case | Steps | Expected | Pri |
|---|---|---|---|---|
| F1-B01 | Script is idempotent | Run `branch_protection.sh` twice (dry-run flag if present) | Same resulting settings; no error the second time | P1 |
| F1-B02 | Script reads back what it set (`gh api repos/.../branches/main/protection`) | Compare | Required contexts == the list of job names in ci.yml | P1 |
| F1-B03 | **Failing test blocks merge**: throwaway PR with one deliberately failing test in service, then extension, then device, then a broken contract example | Four PRs | Each shows a red required check and the merge button blocked | P0 |
| F1-B04 | Throwaway PR touching only `docs/**` | Merge allowed; jobs skipped. **Trap:** a required check that is skipped by a path filter never reports and leaves the PR "Expected: waiting" forever | Either an always-running aggregate job (`ci-ok`, `needs:` all, `if: always()`) is the only required check, or the PR is mergeable. Assurance tests exactly this | P0 |
| F1-B05 | Aggregate job treats `skipped` as pass but `failure` and `cancelled` as fail | Matrix of needs results | Correct | P0 |
| F1-B06 | Direct push to `main` | Rejected for non-admins (admin bypass setting is documented) | P1 |
| F1-B07 | Force-push and branch deletion on `main` | Rejected | P1 |
| F1-B08 | "Require branches to be up to date" and linear history settings as the leader decided | Match script and docs | P2 |
| F1-B09 | Leader/solo-dev workflow: required review count does not make the single owner unable to merge (0 approvals, or admin bypass documented) | Merge possible after green | P1 |
| F1-B10 | Script prints which settings it applied; non-zero exit when the API refuses | True | P1 |
| F1-B20 | **m10 finding**: on a free-plan private repo GitHub may refuse branch protection / rulesets (HTTP 403 "Upgrade to GitHub Pro or make this repository public") | Run the script against the real repo. Record exact status and message in `.team/features/F1/` | P0 |
| F1-B21 | If protection is unavailable | The fallback is written down and active: e.g. a `ci-ok` check plus a local pre-push hook / `make ci` / PR template and the leader's rule "never merge red". "Failing test blocks merge" then reads **not satisfiable by GitHub** and must be re-scoped by the leader, not silently marked pass | P0 |
| F1-B22 | Making the repo public to get protection | Out of scope (publishing needs the user). Assurance only reports | - |
| F1-B23 | `gh` token scopes needed by the script documented | Documented | P2 |

## C. Path filters (story #5): which jobs run for which change (G, one throwaway PR each; or `act`/`paths-filter` unit check)

| ID | Changed path | Must run | Must not run |
|---|---|---|---|
| F1-P01 | `service/src/**` | service, contracts-service | extension, device |
| F1-P02 | `extension/**` | extension | service, device |
| F1-P03 | `device/**` | device | service, extension |
| F1-P04 | `contracts/**` | service + extension + device (all three consumers) | - |
| F1-P05 | `.github/workflows/**` and `scripts/ci/**` | ALL jobs (a broken workflow edit must be exercised) | - |
| F1-P06 | `uv.lock`, `service/pyproject.toml`, `extension/package-lock.json` | the owning component incl. a `uv lock --check` / `npm ci` step | - |
| F1-P07 | `docs/**`, `README.md`, `.team/**` only | none (or only a fast lint) | tests |
| F1-P08 | `Makefile`, `.python-version` | service | - |
| F1-P09 | A PR touching two components | Both run in parallel | - |
| F1-P10 | A rename across components (`git mv` out of `service/`) | Filter sees old and new paths | - |
| F1-P11 | A push to `main` after merge | Full suite runs regardless of filters (so `main` is never "unknown") | - |

## D. Service job (R8: unit tests for all parts)

| ID | Case | Expected | Pri |
|---|---|---|---|
| F1-J01 | `uv sync --frozen` (with `uv lock --check`) on ubuntu, CPU torch | Pass; fails when the lock is stale (F0-T07) | P1 |
| F1-J02 | `ruff check` and `ruff format --check` | A badly formatted file fails the job | P1 |
| F1-J03 | `pytest -m "not slow and not mac"` | Real-model tests (`slow`) and macOS-only (`mac`) deselected; the contract tests run; test count printed | P1 |
| F1-J04 | Markers registered in pytest config (`--strict-markers`), so a typo like `@pytest.mark.slwo` fails instead of silently running or hiding | True | P1 |
| F1-J05 | A test that is skipped for a wrong reason (e.g. missing import) | Skips are listed; a run with > N skips fails or warns (assurance: set a ceiling so a silent mass-skip cannot go green) | P0 |
| F1-J06 | Python 3.12 only; the job does not use the runner's system Python | `python --version` = 3.12 | P2 |
| F1-J07 | Caches: uv cache keyed on `uv.lock`; cold vs warm time recorded | Warm run is faster; cache poisoning impossible from forks (private repo) | P2 |
| F1-J08 | Exit code from pytest propagates (no `|| true`, no `continue-on-error`) | `grep -n "continue-on-error\|\|\| true" ci.yml` empty | P0 |

## E. Extension job

| ID | Case | Expected | Pri |
|---|---|---|---|
| F1-J10 | Node 24; `npm ci` | Pass; fails on a stale lock | P1 |
| F1-J11 | `tsc --noEmit` | Type error fails the job | P1 |
| F1-J12 | `vitest run` | Failing test fails the job | P1 |
| F1-J13 | `wxt build`, then check `.output/chrome-mv3/manifest.json` exists | Pass | P1 |
| F1-J14 | `wxt zip` artifact uploaded | Artifact present, named with the commit; size sane; retention days set | P1 |
| F1-J15 | Manifest sanity step (id from key, host_permissions contains `http://127.0.0.1/*`) | Optional but recommended: a build that drops the S3-critical line goes red | P1 |
| F1-J16 | Playwright e2e is NOT part of F1's `extension` job (it is the F3 `capture-e2e` job, M2) | **Ambiguity** C2: F1 owns `ci.yml`, F3's job description says it lives there. Who writes it? Assurance expects F3 to add it after F1 merges, or F1 to leave a stub | P1 |

## F. Device job

| ID | Case | Expected | Pri |
|---|---|---|---|
| F1-J20 | Node 22 (Node for Max is 22.18); `node --test device/test/**/*.test.mjs` | Pass; a failing test fails the job | P1 |
| F1-J21 | The glob matches nested dirs (`test/lom`, `test/node`, `test/ui`): add a failing test in `test/ui/` | Job red (a glob that only matches one level silently skips tests) | P0 |
| F1-J22 | Zero tests found | Job FAILS (`node --test` exits 0 with no files on some versions) | P0 |
| F1-J23 | Fixture generation (`make fixtures`) is not required for unit tests, or is installed in the job | Tests do not depend on Mac-only paths | P2 |

## G. Contracts job (R1 plumbing: G6 "no level-less result")

| ID | Case | Expected | Pri |
|---|---|---|---|
| F1-K01 | One job (or three) validates every example in pytest, vitest(ajv) and node:test | All three run | P0 |
| F1-K02 | **Mutation:** on a throwaway branch remove `"level"` from `required` in `result.v1.json` | CI RED in the contracts check (shows that "result without level" is gated) | P0 |
| F1-K03 | Add an invalid example that passes validation | CI RED (invalid examples must fail) | P0 |
| F1-K04 | Break only the Node consumer (ajv rejects a valid example due to dialect) | RED, names the suite | P1 |
| F1-K05 | A schema changed but no example touched | Still runs all three | P1 |
| F1-K06 | The node:test consumer exists in wave 1 even though `device/test/**` is thin | **Ambiguity** C3: F1 owns neither `device/test/contracts` nor `extension/tests/unit/contracts`. Who creates them? Otherwise "examples in all 3 suites" is vacuous | P0 |

## H. Timing, cost, reliability

| ID | Case | Expected | Pri |
|---|---|---|---|
| F1-T01 | PR touching all components, warm cache | Green in < 8 min wall clock (3 runs, record each) | P1 |
| F1-T02 | Cold cache | Record; flag if > 12 min | P2 |
| F1-T03 | Jobs run in parallel (service, extension, device, contracts) | Wall time ~ slowest job, not the sum | P2 |
| F1-T04 | Free-tier budget: private repo 2000 Linux min/month. Estimate = runs per PR x minutes. macOS jobs absent from `ci.yml` (M1: weekly + tags only, in F18) | No `macos-*` runner in ci.yml | P1 |
| F1-T05 | Flake check: re-run the same green commit 5 times | 5/5 green | P1 |
| F1-T06 | Runner without audio / sound card | No unit job needs audio | P2 |
| F1-T07 | Network failure during `uv sync` or `npm ci` | Job fails (does not pass with a partial install); a retry is acceptable | P2 |
| F1-T08 | Artifacts and logs do not leak tokens, `HOME` paths, or the owner's email | Clean | P1 |

## I. Negative / interaction cases

| ID | Case | Expected |
|---|---|---|
| F1-N01 | PR from a branch with a conflicting `ci.yml` | Conflict visible; no auto-merge |
| F1-N02 | Re-run failed jobs only | Status updates; aggregate recomputes |
| F1-N03 | Draft PR | Runs (or does not, per decision documented) |
| F1-N04 | Workflow file with a YAML error pushed to a PR | No required check reported -> PR blocked as "waiting" (acceptable; documented) and `actionlint` catches it locally |
| F1-N05 | Tag push `v*` | `ci.yml` does not release (F18) and does not double-run |
| F1-N06 | Fork PR (repo is private; N/A) | Documented N/A |
| F1-N07 | Concurrent PRs | Independent; no shared mutable cache key collision |

## J. Ambiguities and spec gaps

- **C1.** Plist lint before F15 provides the template.
- **C2.** `capture-e2e` (M2) ownership and the ci.yml edit order.
- **C3.** Who creates the Node and Python consumers of the contract examples in wave 1.
- **C4.** Required check naming: per-job names or one aggregate `ci-ok`? The script and the path filters must agree (B04).
- **C5.** m10 outcome decides whether "blocks merge" is achievable at all on the free plan.
- **C6.** `golden.yml` (F11, runs on every PR per Amendment M3) and `nightly-macos.yml` (F18) are separate workflows: should their statuses also be required once they exist? Decide before F11 so branch protection is updated by the script, not by hand.

## K. Counts

About 78 cases: static 10, branch protection 14, path filters 11, service 8, extension 7, device 4, contracts 6, timing 8, negative 7, plus the throwaway-PR runs. All G cases cost Actions minutes: batch them in about 8 PRs. Assurance runs them only on the leader's go.
