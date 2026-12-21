# Contracts

The JSON Schemas in `contracts/schemas/` are the single source of truth for every message between
the extension, the service and the Live device. The full HTTP API is in
`.team/design/implementation.md` §3.1; this page covers the message shapes and the rules around them.

## Files

| Schema | Direction | Used by |
|---|---|---|
| `capture-meta.v1.json` | extension → service (`meta` part of `POST /v1/captures`) | F3, F6 |
| `capture.v1.json` | service → anyone (`GET /v1/captures/{id}`) | F6, F9, F14 |
| `result.v1.json` | service (stored as `analysis-<n>.json`, `POST /v1/analyze` response) | F5, F12, F14 |
| `signals.v1.json` | estimators → scorer, golden snapshots | F4, F5, F11 |
| `event.v1.json` | service → device (`GET /v1/events`) | F6, F8 |
| `ack.v1.json` | device → service (`POST /v1/events/{seq}/ack`) | F6, F8 |
| `analyze-request.v1.json` | device → service (`POST /v1/analyze`) | F12, F14 |
| `review.v1.json` | device, `/label` → service (`POST /v1/reviews`) | F14, F17 |
| `error.v1.json` | service → anyone, every non-2xx body | all |
| `status.v1.json` | service → device, extension (`GET /v1/status`); `needs_review {red, yellow}` feeds the badge (B1) | F6, F9, F14 |
| `common.v1.json` | shared `$defs` only (level, uuid, key name, reasons, warp, …) | — |

Schemas use JSON Schema draft 2020-12. Cross-file references are relative (`"$ref": "common.v1.json#/$defs/level"`)
under the base `$id` `https://crate-capture.local/schemas/`. Validators must register every file in the folder
(Python: `crate_capture.contracts`; ajv: `addSchema` each file).

## Rules

- **Versioning.** A breaking change adds `<name>.v2.json`; the service accepts vN and vN−1. Messages that carry a
  `schema` tag (`capture-meta/1`, `result/1`, `signals/1`) use it to pick the version.
- **Readers ignore unknown fields.** Schemas do not set `additionalProperties: false`. Adding an optional field is
  not a version bump.
- **Levels are never missing (R1, gate G6).** `result.level`, `bpm.level`, `key.level`, `downbeat.level`,
  `system.level` and the `capture.insert` payload `level` are required and must be `green|yellow|red`; `null` fails.
  A yellow or red level (any dimension, and the insert payload) must carry at least one reason.
  The clip level is consistent with its dimensions: `green` only if all four are green, and `red` whenever any is red.
- **Captures.** `capture.level` is absent until a result exists, and present (non-null; the service copies `result.level`, which the schema cannot check)
  once it does. From `analysis_failed`/`delivering` on, `result` is required; in `received`/`analyzing` it is absent.
- **Reason codes** are free `UPPER_SNAKE` strings (`^[A-Z][A-Z0-9_]+$`, at least 2 characters), not an enum, so the scorer can add codes
  without a contract change. The list of codes lives in `docs/confidence.md` (F5).
- **Key names** are `<tonic> <major|minor>` with tonics `C Db D Eb E F F# G Ab A Bb B` (e.g. `Eb major`,
  `F# minor`). Raw model spellings such as S-KEY's `D# Major` must be normalised before they enter any message.
- **IDs.** `capture_id` is a lowercase UUIDv7 in `capture-meta` (audit uses its last 4 hex digits); other ids are
  lowercase UUIDs of any version. Timestamps are RFC 3339 with `Z` or an offset.
- **Paths** sent to or from Live (`clip_path`, `analyze-request.path`, `review.path`) are absolute.
- **Warp.** `warp.mode` is `markers` (≥ 2 markers, S2) or `none` (analysis failed: no warp, m5/T17).
  `clip_mode` is optional, default `region` ( `clip.wav` is the exact user region) or `aligned`. Marker times are seconds
  relative to the start of the file Live loads.
- **Colors** are `0xRRGGBB` integers: green `0x3DC300` (4047616), yellow `0xFFE600` (16770560),
  red `0xFF3636` (16725558).

## Decisions made in F0 (beyond spec §3.2)

| Field | Decision | Why |
|---|---|---|
| `capture-meta.capture_health.peak`, `.tab_muted` | Optional; `peak == 0` or `tab_muted == true` ⇒ red `SILENT_CAPTURE` | S3 rule; F3 and F6 need a shared field |
| `capture-meta.timeline[].kind` | Accepts `track` plus the reserved `seek pause play rate` | F21 needs no v2 |
| `capture-meta.samplette` | Optional or `null` | Capture works on any tab (decision log) |
| `capture-meta.audio.format` | `const "pcm_s24le"` | Spec §3.1; anything else is a 415 |
| `bpm.source`, `key.source` | `analysis`, `samplette`, or `none` (no value) | T17 failure result has no value |
| `result.segment`, `result.signals` | May be `null` | Analysis failed before segmentation/extraction |
| `analyzer_version` | Requires `service` and `thresholds`; the rest optional | Failure results have no model stamps |
| `ack` | `status: failed` requires `error` | The service needs the code for `INSERT_FAILED`/`WARP_FAILED` |
| `review` | Needs a non-null `capture_id` or `path` | A review must point at something |
| `capture.attempts` | 0–3 | §3.4 attempt counter |

## Examples and tests

`contracts/examples/valid/<schema>.<case>.json` must pass and `contracts/examples/invalid/<schema>.<case>.json`
must fail (each invalid example breaks exactly one rule). The `<schema>` prefix before the first dot names the
schema. Every schema has at least one of each. Suites that load them:

- service: `service/tests/contract/` (pytest, `make test-contract`). The S-KEY weights test is `slow` and never runs in CI;
- extension: vitest + ajv (F3/F1);
- device: node:test (F8/F1).

Python API (`crate_capture.contracts`): `validate(name, obj)` raises `ContractError` with every violation;
`errors(name, obj)` returns them as a list; `load_schema(name)`; `SCHEMAS`. Release installs read the schemas
packaged in the wheel (`crate_capture/_schemas`); `CRATE_CAPTURE_CONTRACTS` overrides the folder.
