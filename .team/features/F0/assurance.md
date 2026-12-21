# F0 assurance: scaffold, toolchain, contracts

Branch team/f0-scaffold @ 5f80c3c (main already merged). Date 2026-12-20. Verdict: **SHIP WITH FOLLOW-UPS**

## Results
| Case | Result | Evidence |
|---|---|---|
| F0-T01 cold `uv sync --frozen` (temp copy via git archive, empty uv cache, macOS arm64) | pass | exit 0, 7 s, Python 3.12.16, .venv 775 MB |
| F0-T03 `uv lock --check` | pass | exit 0 (60 packages) |
| F0-T04 imports | pass | essentia 2.1-beta6-dev, torch 2.16.0, numpy 2.5.5, beat_this etc. import |
| F0-T07 stale lock negative | pass | added dep without relock: `uv lock --check` exit 1 |
| F0-T06 / S01 / S02 | pass | .python-version = 3.12; tree present; dev/golden/smoke/m1/fixtures fail loudly (exit 1) |
| F0-T09 vendored S-KEY | pass | LICENSE, NOTICE.md, PATCHES.md, models/ present |
| `make test` | pass | 147 passed, 1 deselected |
| F0-C01/C02 all examples | pass | 20 valid pass, 53 invalid fail, 0 mismatches |
| R1 hand-made: bpm/key/downbeat/system yellow or red with empty reasons | pass (rejected) | |
| R1: clip green with yellow dim; clip green with red dim; clip yellow with red dim | pass (rejected) | |
| R1: clip red with red dim; lowercase reason code | pass (accepted / rejected as expected) | |
| F0-R15 mutation: drop `level` from result `required` | pass | suite went red, 4 failed |
| F0-X01 ajv cross-check | not run | schemas are draft 2020-12; needs `ajv/dist/2020` |
| F0-T02 ubuntu CPU torch, T08 system py3.9, T12 S-KEY sanity, T15 offline | not run | needs CI/ubuntu; deferred |

## Concerns
- **Major**: no green `result` valid example in `contracts/examples/valid` (only yellow and t17 red); the green path is untested by examples. Owner: F0 dev.
- **Minor**: top-level clip `level` yellow with all dimensions green passes (not enforced either way; confirm intended, F5 scorer property). Owner: leader.
- **Minor**: cross-language (ajv) and ubuntu runs unverified; do in F1 CI job. Owner: F1.
- **Minor**: essentia version string is `2.1-beta6-dev`, not the `2.1b6.dev1389` in the plan; harmless, update plan. Owner: assurance.
