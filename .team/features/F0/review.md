# F0 review (peer reviewer, 2026-12-20)

Branch `team/f0-scaffold` @ a4f415f, diff `main...team/f0-scaffold`. Checked against §2, §3, the F0 row, S2/S3 fold-ins,
the Amendments and the "Wave 1 clarifications" on main (0034f53).

**Verdict: CHANGES**

Reproduced: `make test` 118 passed in 5.2 s; `make lock-check` pass; `make lint` clean. Every invalid example fails with
exactly one error, and I checked each error message: all fail for the intended reason. File ownership: every changed
file is in the F0 row (plus `.team/features/F0/**`). Nothing belongs to another feature.

## Blocker

1. **No `status.v1.json`** (`contracts/schemas/`, `service/src/crate_capture/contracts.py:23-33`). The Wave 1
   clarifications make F0 own `status.v1.json` with `needs_review: {red, yellow}` (B1). Failure: F6 builds
   `/v1/status` and F9 mocks it for the badge with no shared schema, so the two can drift (e.g. `needs_review: 3` versus
   `{red, yellow}`) with no test going red. Add the schema (counts per state, oldest non-final age, inserter
   `{instance, last_seen_s}`, unacked events, sync backlog, last errors, audit `{n, wrong_green}`,
   `needs_review {red, yellow}` as required non-negative integers), add it to `SCHEMAS`, add 1 valid and ≥ 2 invalid
   examples (`needs_review` missing; `needs_review.red` negative or a string), and document it in `docs/contract.md`.
2. **`capture.level` is required, with null allowed** (`contracts/schemas/capture.v1.json:6,11`,
   `contracts/examples/valid/capture.received.json:4`, `service/tests/contract/test_levels.py:65-69`). The
   clarification says the level is absent until a result exists. Failure: F6 emits `{"state":"received"}` with no
   level, as the spec now requires, and `validate("capture", …)` rejects it (`'level' is a required property`, which I
   verified). Fix: drop `level` from `required`. Add `if result present then level required (non-null)` and `if result
   absent then level absent`. Update the received example and the tests. The invalid example
   `capture.delivering-null-level.json` should become "level null" (always invalid).

## Major

3. **A non-green level can carry no reasons, and the clip level is not tied to its dimensions**
   (`contracts/schemas/result.v1.json:9-16,70`; `event.v1.json:30,34`). R1 is "a level and its reasons on every
   result". I checked that these pass today: `bpm {level: red, reasons: []}` with a top-level `level: green`, and a
   `capture.insert` payload with `level: red, reasons: []`. Then the device shows a red clip with nothing to review,
   and a green clip can hide a red dimension. Add to `dimension` and the insert payload: `if level ∈ {yellow, red} then
   reasons minItems 1`. Add to `result`: `level: green ⇒` all four dimensions green, and any dimension red ⇒ `level: red`.
   Add one invalid example for each rule.
4. **From `delivering` on, a capture may have no `result`** (`capture.v1.json:21-26`). `capture.inserted` without
   `result` validates (verified). The needs-review list (`GET /captures?needs_review=true`, §5) then has a level but
   no reasons to show. Require `result` for every state except `received`/`analyzing`. This fits naturally with fix 2.
5. **The S-KEY weights are loaded in the default test run** (`service/tests/contract/test_vendored_skey.py:28-42`). The
   test has no `slow` mark, so `make test` and F1's `-m "not slow and not mac"` CI job run the weights. The Wave 1
   clarification says: "CI never loads the S-KEY weights (non-commercial licence)". Mark it `slow`. The sha and the
   import/logging tests can stay in the default run.

## Minor

6. The reason pattern is `^[A-Z][A-Z0-9_]*$` (`common.v1.json:12`), but the clarification says `+`, so a one-letter
   code `"X"` passes. Align it.
7. `clip_mode`: the schema says `{region, aligned}` (`common.v1.json:36`) and matches §4.5. The S2 fold-in says
   "`clip_mode=exact` stays", and the schema rejects `exact` (verified). This is spec wording, not an F0 bug. The
   leader should correct the S2 line to `region`. Also, `clip_mode` is optional and absent from the insert payload.
   That is fine while `aligned` is unused; `docs/contract.md:43` should state the default.
8. The invalid-example test checks only that there is one error (`test_examples.py:37`), not which path. The
   test plan (F0-C02) asks for the path or keyword named in the file name. `result.bad-signals` and
   `review.neither-id-nor-path` give opaque `oneOf`/`anyOf` messages, so they could start failing on another
   field unnoticed. Assert the expected `json_path`, for example through a small map in the test.
9. Coverage against the test plan, which asks for ≥ 3 invalid examples per schema: `analyze-request` (2) and
   `error` (2) are short. Nothing tests `error.message` being empty (the plan expects FAIL, and the schema allows it:
   `common.v1.json:20` has no `minLength`; `test_examples.py:83` even validates `message: ""`). There is no
   `color_rgb` out-of-range or string case (F0-R18), and no case for `event.payload.warp` with one marker.
10. `key.value` null versus `tonic`/`mode` non-null consistency is not enforced (`result.v1.json:56-60`). Low risk,
    but cheap to add (`value null ⇔ tonic null`).
11. Env reproducibility: the lock is good (cp312 only, CPU torch on Linux, no nvidia, frozen). But uv itself is not
    pinned. Add `required-version = ">=0.14,<0.15"` under `[tool.uv]` (`pyproject.toml:56`) so an older uv cannot
    rewrite the lock format.

## What is good
- `$ref` is resolved offline through `referencing.Registry`, and the wheel ships the schemas (`force-include`).
- The `warp.mode=markers ⇒ ≥ 2 markers` rule (S2) is covered by the `result.one-marker` test.
- `SILENT_CAPTURE` fields `peak` and `tab_muted` are in `capture-meta` and match the clarification that peak is computed over the region.
- The nnAudio question is answered with evidence, and the Linux CPU wheels are proven via `--python-platform`.

## Author response (2026-12-20)
| # | Status | Fix |
|---|---|---|
| 1 B | fixed | `status.v1.json` (counts, oldest age, inserter, unacked, sync backlog, last_errors ≤ 10, audit, `needs_review {red, yellow}` required non-negative ints) in `SCHEMAS`; 2 valid, 5 invalid examples; documented |
| 2 B | fixed | `capture.level` not required; result present ⇒ level required non-null; no result ⇒ level absent. `capture.received` example has no level; new invalid `level-null`, `received-level-without-result`, `result-without-capture-level` |
| 3 M | fixed | `common.$defs.nongreen_needs_reasons` applied to every dimension and the insert payload; `result` allOf: green ⇒ all dims green, any dim red ⇒ red. Invalid examples + parametrized tests |
| 4 M | fixed | `result` required in every state except `received`/`analyzing` (`capture.inserted-no-result`) |
| 5 M | fixed | weights test marked `slow`; sha + import/logging tests stay in the default run |
| 6 m | fixed | reason pattern `^[A-Z][A-Z0-9_]+$` (`result.reason-one-letter`) |
| 7 m | doc only | `docs/contract.md` states `clip_mode` default `region`; S2 wording is the leader's |
| 8–10 m | deferred | per leader: skip |
| 11 m | fixed | `required-version = ">=0.14,<0.15"` under `[tool.uv]` |

`make test`: 147 passed, 1 deselected (slow) in 2.6 s; `-m slow`: 1 passed; full run 148 passed. 20 valid / 50 invalid
examples, each invalid failing with exactly one error. `uv lock --check` pass, lint clean.

## Re-review (2026-12-20, at b889a9f)

**Verdict: APPROVE**

I reproduced the checks: `make test` gave 147 passed and 1 slow deselected; `make lock-check` passed; `make lint` was clean.

| # | Check | Result |
|---|---|---|
| 1 B | `status.v1.json` is in `SCHEMAS`, `needs_review {red, yellow}` is required and both are non-negative ints, with 2 valid and 5 invalid examples | resolved |
| 2 B | `capture.received` with no `level` validates. A `level` with no `result` fails, and a `result` with no `level` fails | resolved |
| 3 M | A red `bpm` with `reasons: []` under a green clip now fails 3 ways (dimension must be green, reasons must be non-empty, clip must be red). The insert payload rule is applied | resolved |
| 4 M | `capture` in `inserted` with no `result` fails (`'result' is a required property`) | resolved |
| 5 M | The weights test is marked `slow`. The default run only imports `skey.key_detection`, which does not load `skey.pt` | resolved |

Remaining minors (non-blocking):
- `capture.level` is not tied to `result.level` (`contracts/schemas/capture.v1.json`, first `allOf`). A capture with `level: green` and `result.level: yellow` validates, which I checked. JSON Schema cannot express this equality without `$data`. F6 should assert it in its capture serializer test.
- Items 8 to 10 are deferred by the leader. The S2 `clip_mode=exact` wording in the spec is still the leader's to fix.
