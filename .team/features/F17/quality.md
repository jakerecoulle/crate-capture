# F17 quality done-check: reviews, /label page, `crate-golden export`

Date 2026-12-21. PR #103, branch `team/f17-reviews` @ b59cb0b (68895d3 + review notes only).
Checked against: charter R1, implementation.md F17 row, wave3-rulings F17 (A1-A12) and F14 A3/A4, F17 test-plan/plan/bench/review, `docs/labeling.md`.

## Verdict: BLOCK (one blocker: the user-facing doc; code is sound)

## What I ran myself
- `pytest -m "not slow and not mac"` in `service/`: all pass except `tests/unit/sync/test_folder_retry.py::test_s26_copy_waits_for_a_quiet_pipeline` (F16, flaky: it passes alone, 29/29). Not F17.
- `tests/unit/reviews` + `tests/unit/scoring`: 605 passed. `ruff check` and `ruff format --check`: clean.
- CI: latest `ci` run on this branch is green for 68895d3 (`gh run list`). `gh pr checks 103` prints "no checks reported" (a status-API quirk); trust the run list. b59cb0b adds only `review.md`.

## Acceptance criteria -> tests (implementation.md F17 row)
| Criterion | Proof | Result |
|---|---|---|
| `/reviews` idempotent | T20, T29, S2/B3 tests in `test_reviews_api.py` | ok |
| Clears `needs_review` | T01, T26, B1 tests | ok |
| `/label` loop, metronome per BPM candidate (+x2, /2), drone per key | `core_test.mjs` via `test_core_js.py` (T63/T64/T67/T68); bench T14/T65 are local | unit ok; audio behaviour local only |
| Buttons correct/x2/÷2/tap/pick/skip | `core_test.mjs`, `label_bench.mjs` | ok (browser part local) |
| Queue order: needs_review, audits, unlabelled + prefill | `test_label_queue.py` (T61/T62) | ok |
| `crate-golden export`: gold (confirmed) + silver (metadata), signals copied, no re-extraction | `test_export.py` T04, T06, T80-T87 | ok |
| 10 clips in < 5 min (timed bench) | `bench.md`: 4-5 actions per clip, 2.1 s bot time, 3.2 min is a **model**; timed run with ears is local-only | not proven; see F1 |

## R1 checks
| Check | Verdict | Evidence |
|---|---|---|
| Gold only from explicit confirm or a changed Apply | ok | T06, T07, T08; B1/B2 fixes with `test_review_b1_*`, `test_review_b2_bare_apply_probes_export_no_gold`, `test_apply_with_a_changed_value_is_gold`; bare Apply clears nothing |
| Latest answer wins | ok | `test_t11_conflicting_answers_latest_wins`, `test_b3_changed_back_answer_is_stored_and_wins`, re-analysis tests |
| No duplicate gold | ok | `test_repeats_one_gold_row_per_clip_dimension_value`, S2 tests, same-audio dedupe (A12), T81 idempotent export |
| Analysis failures never gold | ok | 409 `BAD_STATE` for received/analyzing/analysis_failed; stub results have no signals -> `test_t83_failed_and_stale_listed` |
| `AUDIT_WRONG_GREEN` red and registered | ok | `scoring/rules.py` (system, red), `docs/confidence.md`, `test_rules_table.py`, `test_t03_*` (counted once per capture, one alert, `last_errors`) |
| Origin allow-list tested | ok | `test_label_security.py` T40/T41 (foreign, `null`, other port, other extension id, self-origin only on page routes), 421 Host, 415 content type, no CORS, frame-ancestors; Chromium checks in the bench |
| Skip never clears | ok | T01 (bpm and audit) |
| Doc understandable to a non-engineer, short, visual | **FAIL** | see B1 |

## Blocker
**B1. `docs/labeling.md` is written for engineers, not for the user.** It is 54 lines of dense reference. It has:
- internal ids and codes in the body: `REVIEW_INCONSISTENT`, `AUDIT_WRONG_GREEN`, "F14 A3", "F11", `Sec-Fetch-Site`, CSP, `frame-ancestors`, `/status.audit.wrong_green`;
- a whole "Browser security" section (5 bullets) before the user ever learns what to do;
- no first-steps list ("open this, listen, press these 3 things, save") and nothing that says what a loud wrong-green alert means for the user;
- long sentences in "What counts as gold" (the "bare Apply" bullet is 3 clauses with a parenthetical list).
The user has ADHD (short, visual). Fix, small: split in two. Keep `docs/labeling.md` to about one screen: a 5-step "how to label a clip", the button table (keys + meaning only), a 3-line "what becomes a gold label" (your click = label; Samplette's numbers never are; skip = nothing), and what an alert saying a green was wrong means. Move the Export and Browser security sections to `docs/labeling-internals.md` (or a section in a developer doc) and link it. Remove ticket ids from the user page. The T96 doc check should pass for both.

## Should fix before merge (not blocking)
- **F1. 10 clips < 5 min is modelled, not measured.** Acceptable as `tested`; leave the row at `tested` (not `verified`) until the user does the timed run. Log it as a follow-up.
- **F2. A4 is only partly delivered by F17.** F17 delivers the red code, `last_errors`, the F13 alert, the `/status.audit.wrong_green` count. The red banner on the device and popup, and the `doctor` warning, belong to F14, F9/F20 and F15. None of this is in `.team/followups.md` (grep finds no entry). Log three follow-ups so R1's "wrong green is loud" is not dropped silently.
- **F3. Browser security and label-page tests run only locally** (`label_bench.mjs`, no CI job; the PR says so). The test plan marked T07/T43/T45/T46/T47/T69/T70 as CI e2e. The service-level origin tests do run in CI, which covers the allow-list. Log "label page e2e in CI" as a follow-up.
- Follow-ups already acknowledged by the review: S1 (stale clip keeps old gold row), N1-N5, F12 must stamp `analyzer_version` with `snapshot.pinned_stamp()` (else export writes nothing). Make sure each is in `followups.md`, with the F12 interface need as a Major.

## Traceability (for the leader to apply on merge)
- R1: F17 share **tested** (human truth path, wrong-green alert, origin allow-list). R1 stays below **verified** until the user's labels exist.
- R8: F17 export feeds the golden harness, **tested**.
- Definition of done: acceptance criteria met except the timed bench (local-only); unit tests pass; peer review APPROVE (re-review 2); assurance plan covered; **docs: fails B1**; no blocker/major concerns open.

## Result: **BLOCK**
Re-check after B1 (doc split and shortened) and F2/F3 logged in `followups.md`. No code changes needed.
