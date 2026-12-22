# F17 peer review: reviews, /label page, `crate-golden export`

Reviewer: developer (peer). Branch `team/f17-reviews` @ fb7044f, PR #103. Date 2026-12-21.

**Verdict: APPROVE** (after Re-review 2 at the end; round 1 and 2 were CHANGES REQUESTED). Two blocking findings in round 1
treated as an answer. The fixes are small and local to `reviews.py`. Everything else checked holds up.

## What I ran
- `make test` equivalent: **1505 passed**, 24 deselected. `ruff check` clean, `ruff format --check` clean.
- Playwright bench (`label_bench.mjs`), run twice: all checks PASS. Actions per clip were
  `[5,5,6,4,4,5,5,5,5,4]` and `[5,4,6,5,4,4,4,4,4,4]` (see S3).
- Throwaway probe tests (deleted, not committed) against the real app through TestClient: bare Apply,
  repeats with new ids, the wrong-green alert count, origin/Host/content-type attacks, and an XSS title.

## Blocking

**B1. A bare Apply clears `audit` and `needs_review` and drops the capture from the queue.**
`reviews.py:192-201` `answered()` counts any non-skip verdict, `source=apply` included. It is used at
`api/reviews.py:93-101` (flag clearing) and `api/label.py:139` (the "labelled" test for group 2).
- Failure: a green audit capture gets `POST {source: apply, capture_id, bpm_verdict: correct,
  key_verdict: correct}`. The response is 201 and `audit` goes 1 -> 0 (probe P1). The same body on a
  yellow octave capture takes `needs_review` 1 -> 0 (P1b).
- Effect on R1: Apply is the normal flow in Live, so applied greens leave the 1-in-5 audit without a
  human verdict. The audit sample becomes biased toward clips the user did not apply, and a yellow
  disappears from Needs review with no label. F14 A3 says a bare Apply "is NOT a label", so it must not
  clear anything. The service has to enforce this itself, because the F14 device has not landed yet
  and may send these bodies.
- Fix: one helper, e.g. `effective(body)`, that reduces an apply body to its user-chosen dimensions
  (the same rule as `resolve`). Use it in `answered`, flag clearing and the queue. Tests: a bare apply
  keeps `audit=1` and `needs_review=1`, and the item stays in the queue.

**B2. Paths where a bare Apply still becomes gold.**
(a) `reviews.py:308`: `resolve()` returns `downbeat_ok` whatever the source. An apply body with
`downbeat_ok: true` and correct/correct exports a gold row `source=apply, downbeat_ok=true` (probe P2).
(b) `reviews.py:270-275`: `_user_chosen_bpm/_key` treat any `true_bpm`/`true_key` as chosen. Apply with
`correct` + `true_bpm=120.01` (the shown value) + `true_key="D minor"` (the shown key) exports gold and
counts toward "gold greens 1 of 30" (P2).
- Why this is a bare Apply: `check_consistent` (`reviews.py:166-186`) already forces `correct` to mean
  "value ~= shown". So apply + correct + a value is by construction "the user did not change it". A
  device that always attaches the values it applied gives self-confirming greens, which is exactly
  what F14 A3 exists to prevent. `test_export.py` T08 currently asserts this case *is* gold
  ("value chosen"). That test needs to flip, or the leader needs to rule explicitly that picking the
  shown value counts.
- Fix: for `source=apply`, a dimension is user-chosen only when its verdict is not `correct` (so it is
  wrong/double/half/relative/atonal, or a value that differs from shown). Drop `downbeat_ok` from apply
  bodies, because Apply in Live has no downbeat choice. Add tests for (a) and (b).

## Should fix

**S1. A stale clip silently keeps its previous gold row.** `golden/export.py:303-311` replaces rows only
for clips exported in this run. If a clip was exported earlier and is now `stale` (the pinned stamp moved,
or the latest capture is unstamped), the old `labels.csv` row and old snapshot are carried forward, even
when newer reviews of that clip disagree with them. The two stay consistent with each other, so `eval`
will not catch it. The report shows the clip as stale but does not say an older gold label is still live.
Add a "kept from previous export" line per clip, or drop those rows when newer reviews exist.

**S2. Repeats with a new `review_id` are stored as new rows.** Dedupe at `api/reviews.py:45-49` is by
`review_id` only. In probe P3, three identical needs_review posts with fresh ids gave 3 rows and 3
`review.changed` events, but still **one** gold row. So gold is safe, because export merges per clip
and dimension. The row and event noise remains (the poller and hub wake once per row). Either dedupe
identical canonical bodies per (capture, source) or document in `docs/labeling.md` that F14 must reuse
the `review_id` on retry. Not blocking: no duplicate gold.

**S3. The bench action counts do not reproduce.** `scripts/bench/label_bench.mjs:100` clicks Play when
`__label.src === null`, but `src` is null while the next WAV is still decoding (`label.mjs:338-355`). The
bench then counts an extra "Play" and toggles the loop. Wait for the load, for example with an
`S.loading` flag, before deciding. `bench.md` should report a range, not one run. T72 still passes (at
most 6).

## Nits
- N1 `api/reviews.py:30-37`: `_capture_for_path` realpaths every capture inside the write transaction.
  That is O(n) syscalls under the lock. Fine at 100s of captures; index by clip path later.
- N2 `golden/export.py:125-134,265`: when `clip.wav` is missing, the stand-in hash is written as
  `audio_sha256`. Name it as a stand-in or skip the clip.
- N3 `golden/export.py:269-274`: a merged row takes the source of its newest dimension, so bpm from
  `audit` plus key from `apply` is exported as `apply`. F11 counts audits by source, so provenance can be
  lost.
- N4 `web/__init__.py:25`: `GET /v1/captures/{id}` is not in the Sec-Fetch-Site block. Another site
  cannot read it without CORS, so this only matters for consistency with audio.

## Verified OK (with evidence)
| Check | Result |
|---|---|
| Prefill never gold without a click | Page: "Use this" is the only path (`label.mjs:496-497`); text via `textContent`; Save needs play + answer; Enter/Space never save (bench T07 PASS) |
| 409 `REVIEW_CONFLICT`, first wins | `api/reviews.py:45-49` inside `store.tx()` (lock-serialised); T20 and T29 pass |
| Analysis failures never gold | `failure_result` has no `signals`, so export lists `no_signals` (`export.py:241`); `correct/double/half` without a shown value gives 400 (`reviews.py:164`); `received/analyzing/analysis_failed` gives 409 |
| AUDIT_WRONG_GREEN | Red system code registered; P5: 2 green captures called wrong, 3 wrong reviews -> exactly 2 red alerts, `wrong_green: 2`, 2 `last_errors` entries |
| Export writes nothing unmatched | Path-only reviews with no capture are listed, never written; a stamp mismatch is listed as stale and not written; labels are written last after the strict re-read |
| CSRF from any page | `Origin: https://evil.example` 403; `127.0.0.1:8080` 403; `null` 403; `text/plain`, form, multipart and `application/json+x` 415; no CORS headers, and the preflight gets 403 |
| No-Origin cross-site | `Sec-Fetch-Site: cross-site/same-site` gives 403 on reviews, queue and audio (bench T41/T43 PASS in Chromium) |
| DNS rebinding | `Host: evil.example:47823` gives 421 on `/v1/reviews` and `/label` |
| Self-origin scope | Allowed on the page routes only; `POST /v1/captures`, `/v1/status`, `/v1/events` and redeliver with the self origin give 403 |
| XSS from Samplette title | The queue returns the title as JSON data; the page has no `innerHTML`/`insertAdjacentHTML` sinks; CSP `script-src 'self'`; bench T47 PASS |
| Framing | `frame-ancestors 'none'` + `X-Frame-Options: DENY` (bench T45 PASS) |
| app.py edit minimal | 1 import + 4 lines replace 10 (net -6); `health.py` -7 lines |

## Author response (2026-12-21)
- **B1 fixed.** `reviews.effective()` reduces an apply body to the dimensions the user changed (bpm
  wrong/double/half; key wrong/relative/atonal) and drops `downbeat_ok`. `answered`, flag clearing, the
  queue's "labelled" test, `resolve` and `is_wrong_green` all go through it. Tests:
  `test_review_b1_bare_apply_keeps_audit`, `..._keeps_needs_review`, `..._on_unlabelled_stays_unlabelled`,
  `test_apply_with_a_changed_value_clears`.
- **B2 fixed.** (a) and (b) both resolve to nothing. T08 flipped: `correct` + the shown value on an apply
  is a bare Apply. Tests: `test_t08_apply_policy` (new rows), `test_t08_bare_apply_downbeat_is_not_gold`,
  `test_review_b2_bare_apply_probes_export_no_gold` (probe P2 end to end), `test_apply_with_a_changed_value_is_gold`.
- **S2 fixed.** The same answer re-sent with a new `review_id` (same capture, or same path when there is no
  capture) returns the first `review_id`, `duplicate: true`, and adds no row and no event. Export still
  merges per (clip, dimension), so repeats across sources give one gold row:
  `test_s2_resend_with_new_id_is_one_review`, `test_s2_path_resend_deduped`,
  `test_repeats_one_gold_row_per_clip_dimension_value`.
- **S3 fixed.** The page has an `S.loading` flag; the bench waits for it. 3 runs: `[5,4,5,4,4,4,4,4,4,4]` each.
- **S1 deferred (follow-up).** A stale clip keeps its previous gold row. This needs an F11/F17 decision on
  dropping vs keeping labels when the stamp moves; the report already lists the clip as stale.
- **N1-N4:** deferred to follow-ups (no R1 effect).

## Re-review (2026-12-21, @ 4beaa8b)

**Verdict: CHANGES REQUESTED.** B1, B2 and S3 are fixed and verified. The S2 dedupe fix created a new
gold-poisoning path (B3).

Ran: pytest **1517 passed**; ruff clean; bench run twice, 14/14 PASS, T72 `[5,4,5,4,4,4,4,4,4,4]`
(S3 confirmed). Probes were throwaway TestClient tests, deleted afterwards.

| Probe | Result |
|---|---|
| Bare Apply on an audit green: correct + shown values + `downbeat_ok` | `audit` stays 1, still queued, no gold, `audit.n` 0. **B1/B2 fixed** |
| Bare Apply on a yellow with `downbeat_ok` | `needs_review` stays 1, no gold. **Fixed** |
| Apply `double` on a green | Gold 240.02 `apply`; one red wrong-green alert; `downbeat_ok` dropped. OK |
| 10 concurrent posts, same answer, new ids | 1 row, 1 event, 9 `duplicate`. OK |
| Same `review_id`, different body | 409 `REVIEW_CONFLICT`. OK |

**B3 (blocking). Dedupe compares against every earlier review of the capture, and ignores what was
shown.** The code is `api/reviews.py:71-80` with `reviews.py:113-117` (`content_key` has no `_shown`
and no ordering).
- (a) The user changes their mind back. `double`, then `correct`, then `double` again. The third post
  returns the first id as `duplicate` and stores nothing. Export takes the latest stored answer
  (`correct`) and writes gold **85.7**, while the user's last answer was 171.4. The user's final label is
  lost and the wrong value becomes gold.
- (b) Re-analysis. The user says `correct` on shown 85.7. The capture is re-analysed to 120.01 and the
  user says `correct` again. The second post is deduped against the old row, and export writes gold
  **85.7**, though the user confirmed 120.01. This is the T28 case, now broken by dedupe.
- Fix: dedupe only against the **most recent** review of that capture or path. Include `_shown` in the
  key (at least `analyzer_version`, `bpm`, `key`, `anchor_s`), or `result_ref`. Optionally also require
  the same `source`. Tests: A to B to A exports A; re-analysis plus the same verdict stores a new row
  and exports the new value.

S1 deferred: accepted as a follow-up; the report lists the clip. N1-N4 deferred: accepted.

## Author response to re-review (B3)
- **B3 fixed.** A re-send is a duplicate only of the latest review of that capture (or path), with the same
  answer and the same `_shown`. Tests: `test_b3_changed_back_answer_is_stored_and_wins` (double -> correct
  -> double exports 171.4), `test_b3_correct_after_reanalysis_exports_the_new_shown_value` (120.01),
  `test_b3_correct_exports_the_value_shown_at_review_time` (85.7 after a later re-analysis).

## Re-review 2 (2026-12-21, @ 68895d3)

**Verdict: APPROVE.** B3 is fixed. Dedupe now compares a new review only against the latest review of
the same capture or path, and only when the shown result is also the same (`api/reviews.py:71-90`).

Checks run: pytest **1680 passed** (main merged), ruff clean, and the bench: all PASS, T72
`[5,4,5,4,4,4,4,4,4,4]`. The probes were throwaway TestClient tests, deleted after the run.

| Probe | Result |
|---|---|
| Answers double, then correct, then double | All 3 stored; gold **171.4** (the latest answer) |
| Re-analysed (85.7 to 120.01), then `correct` again | Stored, not a duplicate; gold **120.01** |
| Late retry of the first `review_id` after a newer answer | 201 `duplicate`; the newer answer still wins (85.7) |
| Same `review_id`, different body, after the first post | 409 `REVIEW_CONFLICT`; the first answer wins (171.4) |
| 20 concurrent posts that alternate correct and double, all with new ids | 201 for all; 17 rows and 17 events; no two adjacent rows identical. Export picks the stored latest; `needs_review` is cleared |
| Bare Apply after a label | Does not override; gold stays 171.4 |

**Nit N5:** `created_at` is read before the write lock (`api/reviews.py:42`). Under concurrency the
insert order can differ from the `created_at` order. Export and dedupe both sort by
`(created_at, rowid)`, so they still agree. A wall clock that steps backwards could make an earlier
click win. Optionally take `now` inside the transaction.

Still deferred, as agreed: S1 and N1-N4.
