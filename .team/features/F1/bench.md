# F1 bench: base CI

Branch `team/f1-ci`, draft PR #86. Runner image ubuntu-26.04. All times are GitHub wall clock.

## Local static checks

| Check | Result |
|---|---|
| `actionlint .github/workflows/ci.yml` (1.7.12, shellcheck on `run:` blocks) | 0 findings |
| `shellcheck scripts/ci/branch_protection.sh` | 0 findings |
| `ruff check` + `ruff format --check` on `scripts/ci/*.py` (service config) | clean |
| `plist_lint.py --self-test` | good fixture valid; `bad-unclosed` → parse error; `bad-no-label` → missing Label |
| `ci_ok.py` matrix | success+skipped → 0; failure → 1; cancelled → 1; `changes` failed → 1 |
| `pytest_skips.py` | 0 skips → 0; 3 skips with limit 0 → 1 |
| Scope step simulated (bash) | docs-only PR → all false; CI change → all; push → all; service-only → service only |
| `node scripts/ci/contracts/check.mjs` | 11 schemas, 71 examples, verdicts match folders |
| ajv mutation: drop `level` from `result.required` | RED: `result.no-level`, `capture.result-without-level` reported valid |

## GitHub runs

| Run | Content | Wall | Result |
|---|---|---|---|
| 50738850721 | first push | 47 s | red: `astral-sh/setup-uv@v10` does not exist (no moving major tag) → pinned `v10.4.2` |
| 50738995202 | F1 only, cold caches | 1 m 08 s | green. service 35 s (uv sync 58 pkgs in 7.6 s, torch 2.16.0+cpu, cuda None, py 3.12.16, 163 passed / 0 skipped), contracts 11 s, plist-lint 10 s; extension/device/e2e skipped with notices |
| 50739219733 | TEMP: F3 `extension/` + F2 `device/` imported | 2 m 03 s | extension: tsc ok, vitest 58/58, build, manifest ok, zip ok, but artifact upload failed (`.output` is hidden) → fixed with `include-hidden-files`. device 27 s: 4 files, 73/73. **capture-e2e 1 m 28 s: 6 passed, 2 failed** (see below) |
| 50739625924 | TEMP: same + failing service test + failing `device/test/ui/` test | 2 m 25 s | service RED (1 failed, 163 passed); device RED (74 tests, 1 fail: nested dir found); extension green, artifact `extension-<sha>` 13,135 B, 14 days; ci-ok RED listing the three failures |
| 50740071888 | F1 only, warm caches (final) | 1 m 01 s | green. service 28 s (cache restored, 1 pkg prepared) |

The TEMP commits were dropped (force-push); the branch holds only F1 files.

## Acceptance

| AC | Status |
|---|---|
| Path-filtered jobs: service, extension, device, contracts, plist lint | met (each job exercised on real code in runs 50739219733/50739625924) |
| PR green in < 8 min | met: 1 m 01 s warm (F1 only); 2 m 03 s to 2 m 25 s with every job incl. e2e |
| A failing test blocks merge | `ci-ok` goes red on a failing test (proven). **GitHub cannot enforce it** on this plan, see #83 |
| ajv cross-check (F0 follow-up X01) | met: Node and Python verdicts identical on all 71 examples |
| Real ubuntu `uv sync --frozen` (F0 follow-up) | met: CPU torch 2.16.0+cpu, py 3.12.16 managed by uv |

## #83: branch protection on the free private repo

Read-only probe (`scripts/ci/branch_protection.sh`, exit 3):
- `GET repos/jakerecoulle/crate-capture/branches/main/protection` → HTTP 403 "Upgrade to GitHub Pro or make this repository public to enable this feature."
- `GET .../rulesets` → same 403.

So required checks cannot be enforced. Fallback: `ci-ok` still runs on every PR; the leader never merges a PR whose `ci-ok` is not green (`gh pr checks <n>`). `--apply` was not run.

## capture-e2e on the runner (M2 finding, for F3)

Tab capture **works** on ubuntu under xvfb + PulseAudio null sink: 6/8 F3 e2e tests pass. Two fail:
1. `lossless region ...`: correlation 0.475 (needs > 0.999). Likely a sample-rate mismatch (source 44.1 kHz vs Pulse/Chromium 48 kHz) or resampling on the Linux audio path.
2. `browser-wide --mute-audio → SILENT_CAPTURE`: peak 0.500 (expected 0). On Linux, `--mute-audio` does not silence tabCapture.

Both belong to F3. F1's job definition is done: once F3 merges, this job runs on every PR that touches `extension/**` and is part of `ci-ok`.

## Known weaknesses

- The contract-consumer check only warns (not fails) when a component's tests do not read `contracts/examples`.
- `PYTEST_MAX_SKIPS=0`: a feature that adds a legit `skipif` must raise it in `ci.yml`.
- Docs-only PR path (B04) was simulated locally, not run on GitHub: this PR always touches `ci.yml`, which forces every job.
