# F1 plan: base CI

Epic #4 · stories #5 (path-filtered jobs), #6 (required checks script), #83 (protection on free private repo).
Branch `team/f1-ci`.

## Files

| File | What |
|---|---|
| `.github/workflows/ci.yml` | All PR checks (ubuntu only, M1) |
| `scripts/ci/branch_protection.sh` | Probe (default, read-only) / `--apply` required check `ci-ok` on `main` |
| `scripts/ci/contracts/{package.json,package-lock.json,check.mjs}` | ajv 2020 cross-check of every contract example (F0 follow-up X01) |
| `scripts/ci/plist_lint.py` + `scripts/ci/fixtures/plist/*` | Render + `plistlib` lint of the launchd template; self-test on fixtures |
| `scripts/ci/ci_ok.py` | Aggregate: reads `toJSON(needs)` from env; pass = every job `success`/`skipped` AND `changes` = `success` |
| `scripts/ci/pytest_skips.py` | Fails when junit skips > `PYTEST_MAX_SKIPS` (J05) |

## Jobs (ci.yml)

```
changes ─┬─ service        (uv lock --check, sync --frozen, ruff check+format, pytest -m "not slow and not mac", skip ceiling, torch CPU check)
         ├─ contracts      (ajv cross-check + consumer presence warning)
         ├─ extension      (Node 24: npm ci, tsc, vitest, wxt build, manifest check, wxt zip → artifact)
         ├─ capture-e2e    (M2: Node 24, playwright chromium, PulseAudio null sink, HEADED=1 xvfb-run npm run e2e)
         ├─ device         (Node 22: npm ci if lock, find test/**/*.test.mjs, 0 files = fail, node --test)
         └─ plist-lint     (self-test + template, notice if F15 template absent)
ci-ok (if: always(), needs all)  ← the ONLY required check (B04: skipped jobs never block)
```

- Triggers: `pull_request`, `push: branches [main]`, `workflow_dispatch`. No tags (F18 owns tags; N05).
- Path filters (dorny/paths-filter): `ci` group = `.github/workflows/**`, `scripts/ci/**` → forces all jobs. Push to `main` / dispatch → all jobs (P11).
  - service: `service/**`, `contracts/**`, `Makefile`, `.python-version`
  - extension / capture-e2e: `extension/**`, `contracts/**` (e2e: `extension/**` only)
  - device: `device/**`, `contracts/**`
  - contracts: `contracts/**`, `service/src/crate_capture/contracts.py`
  - plist: `scripts/launchd/**`
- Component missing on main (extension/device not merged yet): `changes` outputs `has_extension`, `has_device`, `has_e2e`; jobs skip with a `::notice::`.
- Hardening: top-level `permissions: contents: read` (+ `pull-requests: read` only on `changes`); `timeout-minutes` ≤ 15 each; concurrency cancels superseded PR runs only; no secrets, no `pull_request_target`, no `${{ github.event.* }}` in `run:`; actions pinned to major tags.

## branch_protection.sh

- `set -euo pipefail`; requires `gh auth status`; repo from `gh repo view` or `$REPO`.
- Default = probe: `GET branches/main/protection` → prints state; 403 "Upgrade to GitHub Pro" → prints fallback, exit 3.
- `--apply`: `PUT` protection: required check `ci-ok` (strict=false), 0 approvals, admins not enforced (solo dev can merge), no force-push / deletion; then reads back and compares contexts. Idempotent (PUT).
- I will NOT run `--apply` (leader: no settings changes). Only the probe.

## Edge cases

- `changes` fails → other jobs skip → `ci-ok` must fail (handled in ci_ok.py).
- Skipped required check stuck "Expected" → avoided: only `ci-ok` is required.
- `node --test` with 0 files exits 0 → explicit count check.
- Nested test dirs → `find`, not a shell glob.

## Tests / bench

- `actionlint`, `shellcheck`, local runs of each script (incl. negative fixtures, ci_ok matrix).
- Draft PR: real ubuntu run; record per-job time, total wall time (< 8 min target), cold vs warm.
- Probe run of capture-e2e with F3 code (temporary commit, then dropped) to answer M2 on the runner.
