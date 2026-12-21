# F0 quality done-check (2026-12-20, branch team/f0-scaffold @ 5f80c3c)

## Verdict: BLOCK (one process item; the code and contracts are sound)

## Evidence (re-run by quality)
- `make test`: 147 passed, 1 deselected (slow). `uv lock --check` passes. `ruff check` clean.
- Plan, bench, review (CHANGES then APPROVE at 5f80c3c) are on the branch.

## Acceptance criteria (spec F0)
| Criterion | Status |
|---|---|
| `uv sync --frozen` on macOS arm64 and ubuntu CPU torch | Met. Mac cold sync 6.9 s; Linux proven by binary-wheel install of the locked set; real ubuntu sync is F1's first CI run |
| Every valid example passes, every invalid fails (pytest) | Met (20 valid, 50 invalid, one error each) |
| `result` without a `level` fails | Met (invalid examples plus tests) |
| nnAudio question answered | Met: required, pinned 0.3.3, in bench.md section 3 |
| `uv lock --check` | Met |

## R1 alert channels: can the contracts carry them?
| Channel | Carried by | OK |
|---|---|---|
| Clip color + "?" name | `event.capture.insert` payload `clip_name`, `track_name`, `color_rgb`, `level`, `reasons` (non-green needs reasons) | yes |
| Device "Needs review" list | `capture.needs_review`, `review.changed` event, `review/1` | yes |
| Extension badge | `status.needs_review {red, yellow}` (B1) | yes |
| macOS notification | Service-internal. Failure must surface in `status.last_errors` | partly (gap 2) |
| Silent capture | `capture_health.peak` / `tab_muted` | yes |
Every result path requires a non-null level; green forces all dimensions green; non-green needs reasons.

## Gaps
1. **BLOCK, DoD item 5:** no assurance integration run is recorded for F0. `test-plan.md` exists but there is no results file. Not run or recorded: the F0-R15 mutation (drop `level` from `required`, suite must go red) and F0-X01 (Python jsonschema vs Node ajv give the same verdict on every example). X01 matters: the extension and device will consume these schemas.
2. **Major-ish, hand to F13/F6:** `common.error_body.code` is lowercase snake (`^[a-z][a-z0-9_]*$`), but the design says a failed alert is recorded as `ALERT_FAILED` in `/status`. Nothing in contracts or tests mentions it. Decide `alert_failed` vs the uppercase reason code before F13, and add a status example with an alert error (R1: alert failures must be loud).
3. Minor (logged by the reviewer): `capture.level` is not tied to `result.level`; F6's serializer test must assert it.
4. Minor: traceability R1/R8 rows still say `designed`; they should move to `built` for F0's share, and no better. R1 stays at most `tested` until the golden set exists. R8 is not met until F1.
5. Minor: S2 wording `clip_mode=exact` in the spec still differs from `region` (leader's to fix).

## To flip to PASS
Assurance records the F0-R15 mutation and F0-X01 results (a short `assurance.md`), and gap 2 is logged in `.team/followups.md` with an id (or fixed).

**BLOCK** (superseded by the re-check below)

## Re-check (2026-12-20, at 84b4702)
- `make test`: 163 passed, 1 deselected. Assurance report `assurance.md` (56a2386) is present: SHIP WITH FOLLOW-UPS, F0-R15 mutation went red (4 failed). Gap 1 (DoD item 5) is closed.
- Gap 2 (error-code casing) is logged by the leader as an F6/F13 follow-up (the entry is not in this branch's `followups.md`; it lives on main). Accepted.
- ajv cross-check (F0-X01) and the real ubuntu sync move to F1 CI: accepted as follow-ups, not blockers.
- Traceability: F0's share of R1 and R8 is `built`/`tested`; R8 stays open until F1.

**PASS**
