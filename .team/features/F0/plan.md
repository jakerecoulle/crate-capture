# F0 plan: scaffold, toolchain, contracts (Refs #1, #2, #3)

Branch `team/f0-scaffold`. Owns only the files in the spec §6 F0 row.

## Files
| Path | What |
|---|---|
| `Makefile` | `install` (uv sync --frozen), `lock-check`, `test-contract`, `test`, `lint`; other targets (dev, golden, smoke, m1, fixtures) are stubs that print "owned by Fn" |
| `.python-version` | `3.12` |
| `.gitignore` | add `service/.venv`, `.ruff_cache`, model caches |
| `README.md` | layout + quick start |
| `contracts/schemas/*.v1.json` | the 9 schemas + `common.v1.json` (shared `$defs`: level, key name, uuid, uuidv7, datetime, reasons, warp) |
| `contracts/examples/{valid,invalid}/<schema>.<case>.json` | ≥1 valid and ≥2 invalid per schema |
| `service/pyproject.toml`, `service/uv.lock` | hatchling; py `>=3.12,<3.13`; all runtime deps from spec §2 pins; CPU torch index on Linux; `environments` = macOS arm64 + Linux x86_64 only |
| `service/vendor/skey/` | 4 inference files + `__init__.py` + `models/skey.pt` @ 80d9590, `LICENSE`, `NOTICE.md` (weights non-commercial), `PATCHES.md` |
| `service/src/crate_capture/__init__.py` | `__version__ = "0.1.0"` |
| `service/src/crate_capture/contracts.py` | schema loader + validator |
| `service/tests/contract/` | example tests, level-required tests, schema self-check, vendored S-KEY import + sha test |
| `docs/contract.md` | human summary of every schema, versioning rules, how each suite loads examples |

## contracts.py API
```python
SCHEMAS: tuple[str, ...]                      # "capture-meta", "capture", "result", ...
class ContractError(ValueError): errors: list[str]
def schemas_dir() -> Path                     # $CRATE_CAPTURE_CONTRACTS > packaged copy > repo contracts/schemas
def load_schema(name: str, version: int = 1) -> dict
def validator(name: str, version: int = 1) -> jsonschema.Validator   # cached; cross-file $ref via referencing.Registry
def errors(name: str, instance: Any, version: int = 1) -> list[str]
def validate(name: str, instance: Any, version: int = 1) -> None    # raises ContractError
```
Wheel packaging: hatch `force-include` copies `../contracts/schemas` to `crate_capture/_schemas` so a release install never reads the dev tree.

## Contract decisions (beyond §3.2)
- Every `level` (result top, bpm, key, downbeat, system, event payload) is required and an enum; null fails (G6).
- `capture.level` may be null only in `received`/`analyzing`; from `delivering` on it is required.
- Reason codes: pattern `^[A-Z][A-Z0-9_]*$`, not an enum, so F5 can add codes without editing contracts.
- `warp.mode` ∈ {markers, none}; `markers` ⇒ ≥ 2 markers (S2). `none` covers m5/T17 failures. `clip_mode` ∈ {region, aligned}.
- `capture_health` gains optional `peak` and `tab_muted` (S3 `SILENT_CAPTURE` rule) so F3 and F6 agree.
- Timeline kinds accept the 5 reserved kinds (track, seek, pause, play, rate) so F21 needs no v2.
- `samplette` is optional/null (capture works on any tab). Unknown fields allowed everywhere (readers ignore them).

## S-KEY vendoring
Import name stays `skey` (hatch maps `vendor/skey` → top-level `skey`), files verbatim except: drop import-time `logging.basicConfig` (it would hijack service logging). Logged in `PATCHES.md`. `hcqt.py` subclasses `nnAudio.features.vqt.VQT` → **nnAudio is required** (0.3.3, pure-python wheel). Also needs `einops`, `tqdm`, `torchaudio` (AmplitudeToDB/Resample are compute only, no torchcodec).

## Tests
1. every valid example validates; every invalid fails; each schema has ≥1 of each.
2. `result` without top-level `level`, or with `level: null`, or missing `bpm.level`/`key.level`/`downbeat.level`/`system.level` fails.
3. `capture` in `delivering` with null level fails.
4. every schema is itself a valid Draft 2020-12 schema; `$id` matches filename.
5. vendored S-KEY: `skey.pt` sha256 matches NOTICE; `import skey` works; model components build and give a 24-way softmax that sums to 1 on 2 s of noise (marked `slow`? no, it is ~1 s).

## Bench
- `uv lock --check`; `uv sync --frozen` from scratch on macOS arm64 (time, venv size).
- Linux: `uv sync --frozen` in a `python:3.12`/`ubuntu` container if docker exists; otherwise `uv pip compile`/lock inspection proving cp312 manylinux x86_64 CPU wheels exist for the locked torch/torchaudio (URLs in lock).
- S-KEY on the S1 fixtures (A minor 120, F# minor 97, C major 174) via vendored code → keys match S1.
