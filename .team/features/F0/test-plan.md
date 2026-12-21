# F0 test plan: scaffold, toolchain, contracts

Epic #1. Stories #2 (F0.1 skeleton, pinned env, vendored S-KEY), #3 (F0.2 schemas and example tests).
Written from the spec (`design/implementation.md` §2, §3, §6 F0, Amendments) before any F0 code. Author: assurance. Date 2026-12-20.

Legend. Auto: **A** = automated in CI, **S** = scripted by assurance on the Mac or ubuntu, **M** = manual.
Priority: **P0** = R1 path (a miss can let a level-less or wrong result through), **P1** = blocks other features, **P2** = polish.

## Acceptance criteria (spec §6 F0) mapped to cases

| AC | Cases |
|---|---|
| `uv sync --frozen` works on macOS arm64 and ubuntu (CPU torch) | F0-T01..T08 |
| every valid example passes, every invalid one fails | F0-C01..C04 |
| `result` without a `level` fails | F0-R01..R10 |
| the nnAudio question is answered | F0-T09..T11 |
| `uv lock --check` | F0-T03 |
| Makefile, README, .gitignore, .python-version, docs/contract.md present | F0-S01..S06 |

## A. Contract schemas (story #3, pytest `service/tests/contract/**`)

### A1. Example discovery
| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F0-C01 | Parametrize over `contracts/examples/valid/<schema>.*.json` | Each validates against `contracts/schemas/<schema>.v1.json` | A | P1 |
| F0-C02 | Parametrize over `contracts/examples/invalid/<schema>.*.json` | Each FAILS validation; the test also asserts the failing JSON path or keyword named in the file name (e.g. `result.missing-level.json` fails on `level`), so an example cannot fail for the wrong reason | A | P0 |
| F0-C03 | Coverage guard: all nine schemas (`capture-meta, capture, result, signals, event, ack, analyze-request, review, error`) each have >= 1 valid and >= 3 invalid examples; a schema with none fails the suite | Suite fails when an example folder is empty or a schema is added without examples | A | P1 |
| F0-C04 | Orphan guard: an example whose schema name matches no schema file | Suite fails (typo guard) | A | P2 |
| F0-C05 | Schemas are valid JSON Schema themselves (`Draft*Validator.check_schema`) and `$ref`s resolve offline (network blocked) | Pass; no HTTP fetch of `$id` | A | P1 |
| F0-C06 | Loader `crate_capture.contracts`: `validate(name, obj)` raises on invalid, returns on valid; unknown schema name raises a clear error | Pass | A | P1 |

### A2. R1: confidence must be present (top priority, G6 / DoD "schema test fails on a missing or null confidence")
| ID | Case | Expected | Auto |
|---|---|---|---|
| F0-R01 | `result/1` valid green, valid yellow, valid red examples exist (each with all five levels set) | All three pass | A |
| F0-R02 | `result` with top-level `level` deleted | FAIL | A |
| F0-R03 | `result` with `level: null` | FAIL | A |
| F0-R04 | `result.bpm.level` missing / null | FAIL (two cases) | A |
| F0-R05 | `result.key.level` missing / null | FAIL (two cases) | A |
| F0-R06 | `result.downbeat.level` missing / null | FAIL (two cases) | A |
| F0-R07 | `result.system.level` missing / null | FAIL (two cases) | A |
| F0-R08 | `level` outside the enum: `"blue"`, `"GREEN"`, `"Green"`, `""`, `0`, `true` | FAIL each | A |
| F0-R09 | Result with a value but no confidence: `bpm: {value: 85}` with no level | FAIL | A |
| F0-R10 | Result with no value: `bpm.value: null`, `level: red` (T17 shape, `?? BPM`) | PASS (value may be null; level may not) | A |
| F0-R11 | `event.capture.insert` payload without `level` or without `color_rgb` | FAIL (device must never receive an insert without a level) | A |
| F0-R12 | `event.capture.insert` with `level: green` but `reasons` non-empty | Recorded: schema cannot enforce. Assurance notes this as a scorer property (F5), not an F0 failure | A (F5) |
| F0-R13 | `capture/1` `result` present but `level` absent | FAIL | A |
| F0-R14 | `capture/1` in state `received` (no result yet): `level` null/absent | PASS. **Ambiguity** A1 below | A |
| F0-R15 | Mutation: temporarily delete `"level"` from `required` in the result schema | The invalid examples R02..R07 now pass, so the suite goes RED (proves the tests can fail). Run once by assurance, recorded in assurance.md | S |
| F0-R16 | Warp block: `warp.mode=markers` with 0 or 1 marker | FAIL (S2: >= 2 markers or Live's guessed tempo wins). **Ambiguity** A2 | A |
| F0-R17 | `warp.markers[].sample_time` / `beat_time` as strings | FAIL | A |
| F0-R18 | `color_rgb` not an integer in 0..0xFFFFFF (negative, string `"#3DC300"`, float) | FAIL | A |

### A3. Per-schema field rules (valid and invalid pairs)
| ID | Schema | Cases (each its own invalid example) | Auto |
|---|---|---|---|
| F0-S-meta | `capture-meta/1` | missing `capture_id`; `capture_id` not a UUID; `sha256` not 64 hex; `format` not `pcm_s24le` (e.g. `pcm_f32le`, `pcm_s16le`); `sample_rate` 0 or float; `channels` 0 or 3 (decide: spec only shows 2; mono must pass); `region.marked_with` not in `hotkey|global_hotkey|popup|last30`; `timeline[].kind` unknown (e.g. `seek`: reserved for F21, **Ambiguity** A3); `samplette.key`/`tempo` null PASS; `samplette.warnings` missing; `captured_at` not RFC 3339; `schema` != `capture-meta/1`; negative frames. Unknown extra field PASS (readers ignore unknown) | A |
| F0-S-meta2 | `capture-meta/1` | Non-Samplette capture (story #84): `samplette` absent or null with `warnings`. Whichever the schema chooses must be documented and match F3. **Ambiguity** A4 | A |
| F0-S-meta3 | `capture-meta/1` | `capture_health.playback_rate` null PASS, 1.0 PASS, `"1.25"` string FAIL; `dropped_quanta` negative FAIL | A |
| F0-S-sig | `signals/1` | `t_bt` null PASS (fewer than 8 beats); `t_es` null PASS; `drift` null PASS; `sk_top` with 3 entries FAIL; `sk_margin` outside 0..1 FAIL; `downbeat.beats_per_bar` 5 FAIL or PASS? (spec: spacing_mode in {3,4} for green, anything recorded: PASS, record it); `health.region_spans_tracks` missing FAIL; missing `schema` FAIL | A |
| F0-S-evt | `event/1` | `seq` 0 or negative FAIL; type not in `capture.insert|review.changed` FAIL; `review.changed` with `payload: {}` FAIL (capture_id needed); `stale`, `created_offline` missing FAIL; `payload.warp.mode` not `markers` FAIL (v1: markers only; DRIFT_SEVERE still uses markers) | A |
| F0-S-ack | `ack/1` | status outside `inserted|duplicate|inboxed|failed` FAIL; `failed` without `error.code` (**Ambiguity** A5); `readback` free-form PASS; `instance` not a UUID FAIL | A |
| F0-S-rev | `review/1` | `source` outside the four; `bpm_verdict` outside `correct|wrong|double|half|skip`; `key_verdict` outside `correct|wrong|relative|skip`; both `capture_id` and `path` null (**Ambiguity** A6); `true_bpm` <= 0 FAIL; `review_id` not UUID | A |
| F0-S-err | `error/1` | missing `retryable`; `code` not snake_case (`"NotFound"`); `message` empty | A |
| F0-S-an | `analyze-request/1` | `path` relative FAIL (`not_absolute`); `region.start_s >= end_s` (not expressible in JSON Schema: documented, enforced in service; assert docs say so); `region` omitted PASS; `request_id` missing FAIL | A |
| F0-S-cap | `capture/1` | `state` outside the ten states in §3.4 FAIL (`received, analyzing, delivering, inserted, inboxed, insert_failed, dismissed, analysis_failed`) and each valid state PASSes; `attempts` negative FAIL; `needs_review` missing FAIL | A |
| F0-S-res | `result/1` | `analyzer_version` missing any of its 8 keys FAIL; `display.clip_name` missing FAIL; `bpm.warp_bpm` missing when `warp.mode=markers` (**Ambiguity** A7); `reasons` item not in the reason-code enum (**Ambiguity** A8); `calibrating`/`audit` not boolean FAIL | A |
| F0-S-ver | all | Version handling: `schema` value `x/2` rejected; `x/1` accepted; no `x/0` exists at v1 so N-1 tolerance is untestable (note, not a failure) | A |

### A4. Cross-language consumption (R8: "examples in all 3 suites")
| ID | Case | Expected | Auto |
|---|---|---|---|
| F0-X01 | Validate every valid and invalid example with Python `jsonschema` AND Node `ajv` (assurance scratch script, later F1's contracts job) | Identical verdict on every file. A mismatch is a Major (extension and device would disagree with the service) | S |
| F0-X02 | Schema dialect is one that both `jsonschema` and `ajv` support without flags (draft-07, or 2020-12 with `ajv/dist/2020`) | Documented in `docs/contract.md`; X01 passes | S |
| F0-X03 | Example files are plain JSON (no comments, no trailing commas, UTF-8, LF) and include a non-ASCII case (`Björk – Jóga`, clip name with `·`) | Parse in Python, Node; round-trip unchanged | A |
| F0-X04 | `docs/contract.md` lists every endpoint and error code of §3.1 and every schema; link check | No dead relative links; every `code` in `error` examples appears in the doc | A |

## B. Toolchain and environment (story #2)

| ID | Case | Steps | Expected | Auto |
|---|---|---|---|---|
| F0-T01 | Fresh clone on macOS arm64 | `rm -rf service/.venv; cd service; uv sync --frozen` with an empty uv cache | Exit 0; Python is 3.12.x (never system 3.9) | S |
| F0-T02 | Fresh clone on ubuntu 24.04 (CI runner or docker) | same | Exit 0; `torch.version.cuda is None`; torch comes from the CPU index; **[U]**: cp312 wheel exists on the CPU index for the locked torch | S/A |
| F0-T03 | Lock integrity | `uv lock --check`; `uv lock` again | No diff either time (deterministic) | A |
| F0-T04 | Imports | `uv run python -c "import essentia, beat_this, torch, torchaudio, mir_eval, soundfile, soxr, fastapi, uvicorn, pydantic, numpy, jsonschema"` | Exit 0; `essentia.__version__ == 2.1b6.dev1389`; `beat_this` 1.1.0; numpy >= 2.2; torch >= 2.7 | A |
| F0-T05 | Pins | Parse `pyproject.toml`: `requires-python = ">=3.12,<3.13"`, `override-dependencies` as in §2, CPU index marker for linux only, scripts `crate-capture` and `crate-golden` declared | Matches | A |
| F0-T06 | `.python-version` | `cat` | `3.12` | A |
| F0-T07 | Stale lock negative | Add a dependency to pyproject without relocking | `uv lock --check` exits non-zero (CI would catch it) | S |
| F0-T08 | System Python 3.9 on PATH | `uv sync --frozen` with `UV_PYTHON_PREFERENCE=only-system` unset | uv still picks the managed 3.12; never silently builds on 3.9 | S |
| F0-T09 | S-KEY vendoring | `service/vendor/skey/` has the four inference files, `skey.pt`, `LICENSE`, weights `NOTICE`; the commit `80d9590e150b836a341dfc6dbf05aa20bc81d10b` is recorded in a README or `VENDORED.md` | Present; skey.pt size < 100 MB (GitHub push limit) and its sha256 recorded | A |
| F0-T10 | **nnAudio question answered** | Read where F0 records it. Then: in a clean env run the vendored model on 1 s of noise at 22050 Hz | Answer is written down (needs `nnAudio` or not); if needed it is in `uv.lock`; the forward pass returns a 24-way softmax that sums to 1 +/- 1e-4 | A (smoke) |
| F0-T11 | Vendored import path | `python -c "from vendor.skey ..."` or the documented import works from an installed package, not only from the repo root cwd | Works from another cwd | S |
| F0-T12 | Vendored model sanity (feeds F4) | S-KEY on a synthetic C-major triad loop | Top-1 is C major (loose sanity, not accuracy) | S |
| F0-T13 | torch/numpy ABI | `python -c "import torch, numpy; torch.from_numpy(numpy.zeros(3))"` | No warning about numpy ABI | A |
| F0-T14 | Cold install time and size | Time `uv sync --frozen` cold on the Mac | Recorded (info). Flag if > 10 min or `.venv` > 3 GB | S |
| F0-T15 | Offline re-sync | After a successful sync, disconnect, `uv sync --frozen` | Succeeds from cache (R7: no network dependency at run time) | S |

## C. Skeleton and files (story #2)

| ID | Case | Expected | Auto |
|---|---|---|---|
| F0-S01 | Tree matches §2: `contracts/{schemas,examples/{valid,invalid}}`, `service/{pyproject.toml,uv.lock,vendor,src/crate_capture/{__init__,contracts}.py,tests/contract}`, `docs/contract.md`, `Makefile`, `README.md`, `.gitignore`, `.python-version` | All present | A |
| F0-S02 | `make -n <target>` for `install, dev, test, golden, smoke, m1, fixtures` | Every target exists. Targets whose feature has not landed fail loudly with a message ("F6 not merged"), they never exit 0 doing nothing (**Ambiguity** A9) | A |
| F0-S03 | `make test` | Runs the contract suite; exit 0 on a green tree, non-zero if one example breaks | A |
| F0-S04 | `.gitignore` | `git check-ignore` returns ignored for: `service/.venv`, `**/__pycache__`, `extension/node_modules`, `extension/.output`, `extension/test-results`, `device/fixtures/*.wav`, `.wxt`, `*.sqlite`, `.DS_Store`. NOT ignored: `uv.lock`, `contracts/**`, `service/vendor/skey/skey.pt`, `.team/**`, `.github/**` | A |
| F0-S05 | File ownership (process check) | `git diff --name-only main...F0` touches only paths F0 owns (§6). A touch of `extension/**`, `device/**`, or another feature's path is a Minor | S |
| F0-S06 | README | Quick start works verbatim from a clean clone; names the Mac prerequisites (uv, Node 24, Live 12.4.16, Max 9.1.5) and the port 47823 | M |
| F0-S07 | Secrets | `git grep -nE "(AKIA|ghp_|BEGIN .*PRIVATE KEY)"` clean; no absolute `/Users/...` paths in committed files except docs examples | A |
| F0-S08 | `uv.lock` committed and `service/` has no stray `requirements.txt` second source of truth | True | A |
| F0-S09 | LICENSE/NOTICE for S-KEY weights present (license compatibility for a private repo) | Present | A |

## D. Negative and failure cases

| ID | Case | Expected |
|---|---|---|
| F0-N01 | Schema file with a syntax error committed | pytest collection fails loudly, not skipped |
| F0-N02 | Example files with the wrong naming (`foo.json`) | C04 fails the suite |
| F0-N03 | Very large payload (50 MB JSON) to `validate` | Completes < 5 s or the doc states a limit (service rejects bodies anyway) |
| F0-N04 | Deeply nested `signals` / extra unknown fields | Unknown fields ignored (PASS); depth bomb does not crash |
| F0-N05 | uv missing from PATH | README names the install command; `make install` prints it, not a stack trace |
| F0-N06 | Disk full during `uv sync` | Non-zero exit, no half-written `.venv` marked ready (info) |

## E. Ambiguities to settle with the leader (assurance will test the stricter reading until told otherwise)

- **A1.** `capture/1.level` while no result exists: null or absent? R1 says "no result path may emit a value without a level", but a `received` capture has no value.
- **A2.** `warp.markers` minimum count (>= 2) is stated in prose (S2 fold-in) but not as a schema rule.
- **A3.** `timeline.kind` in v1: is `seek|pause|play|rate` rejected by the schema, or accepted and ignored? Spec says "reserved".
- **A4.** `samplette` block on a non-Samplette tab: absent, null, or object with all-null fields + `warnings`?
- **A5.** `ack.status=failed` must carry `error.code` (WARP_FAILED needs it): required by schema or not?
- **A6.** `review/1`: at least one of `capture_id` or `path` must be non-null (both null is meaningless).
- **A7.** `result.bpm.warp_bpm` required when `warp.mode=markers` (name BPM == warp BPM invariant needs it).
- **A8.** Reason codes: enum in the schema (strict, catches typos) or free strings? Amendments added `META_RESOLVED`, `KEY_META_RESOLVED`, `ESTIMATOR_CONFLICT`, `UNSAVED_CLIP`, `ANALYZER_UNAVAILABLE`, `SILENT_CAPTURE`; §4.4 says `EST_DISAGREE_META_RESOLVED`. Naming drift between §4.4 and Amendment M4 must be reconciled before F5 and F0 both codify it.
- **A9.** `make` targets for later features: stub that fails loudly, or absent?
- **A10.** `/status` gained `needs_review: {red, yellow}` (Amendment B1) but no `status` schema is in F0's list. F6 "adds its contract test": confirm F0 does not need to ship `status.v1.json`.
- **A11.** `crate-capture` / `crate-golden` entry points are declared in F0 but their modules land in F6/F11. `uv sync` must not fail on a missing module; confirm.

## F. Counts

Automated rows: about 75 (C 6, R 18, per-schema groups about 35 pytest parametrized cases, T 9, S 8). Scripted by assurance: 12. Manual: 2. Cases with an explicit R1 purpose: R01..R18 plus F0-S-evt/res.
