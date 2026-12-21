# F17 assurance: reviews, /label page, golden export

Integration test, 2026-12-21. Branch `team/f17-reviews` @ b59cb0b (PR #103), real service on port 47895 (tmp HOME, tmp library, stub pipeline, fake notifier runner so no sound or banner), Playwright Chromium headless. 17 seeded captures: 4 green-unlabelled, 3 audit green, 6 yellow, 2 red, 1 `analysis_failed`. Nothing touched Ableton folders or the user's Chrome.

## Verdict (re-test @ 22ab9a0): SHIP

See Re-test at the end. B1 and M1 are fixed. The original verdict below is kept for history: DO NOT SHIP until B1 is fixed.

F17 itself behaves correctly in every scenario. But the branch does not merge cleanly with current main (13 commits behind): `service/src/crate_capture/app.py` conflicts with F6b, which replaced the `@app.middleware("http")` guard with a pure-ASGI `_Guard`. Taking main's side silently drops the F17 Origin allow-list and Sec-Fetch-Site rules (`web.guard`). I resolved it in a scratch merge only (call `web.guard` from `_Guard`): ruff clean, **1727 passed**.

## Results

| # | Case | Result | Evidence |
|---|---|---|---|
| 1 | Label 10 clips on /label, count actions | PASS | Actions per clip `[5,4,4,4,4,4,4,4,4,4]` (first clip needs Play), plus 1 skip on the failed capture. 10 POSTs, 0 external requests, 0 dialogs. Skipping the failed capture left it in Needs review |
| 2 | Bare Apply gives no gold; changed value gives one gold | PASS | apply correct+shown values+downbeat: 201, no gold. apply double: gold 200 (2 x 100), key blank. Re-send with new id: one row |
| 3 | double, correct, double: latest wins | PASS | 3 rows stored, gold 208 (2 x 104), one `conflicts` line in the export report |
| 4a | Audit confirm of a green is gold | PASS | `gold/3d173a..., audit, 132, B minor`; its silver row was dropped on re-export |
| 4b | Audit marks green wrong | PASS | `AUDIT_WRONG_GREEN` in `/status.last_errors` and `audit.wrong_green`, result stays green, one fake-notifier call per wrong green (repeats for the same capture did not re-notify) |
| 5 | Concurrent reviews, first wins | PASS | 8 parallel posts, same review_id, mixed bodies: 3 x 201 (identical to the first body) and 5 x 409 `REVIEW_CONFLICT`, one row stored (the first, `double`) |
| 6 | Failed analysis never in gold | PASS | 3 posts on the `analysis_failed` capture: 409 `BAD_STATE`, 0 rows. Export lists it under `no_signals`, not written |
| 7 | `crate-golden export` into temp dir | PASS (see M1) | 12 gold rows, all match what was answered. Unanswered clips are silver only. Re-export into the same dir differs only by the new audit row. No `baseline.json`. Repo files untouched |
| 8a | Cross-origin POST (evil.example, 127.0.0.1:8080) | PASS | 403 `FORBIDDEN_ORIGIN` |
| 8b | Another local page: no-cors text/plain fetch, CORS JSON fetch, text/plain form POST, queue read, iframe of /label | PASS | In Chromium: 0 rows written, read and CORS blocked, iframe blocked |
| 8c | text/plain and urlencoded POST | PASS | 415 |
| 8d | `Origin: null` | PASS | 403 |
| 8e | Bad Host on /v1/reviews, /label, queue | PASS | 421 |
| 8f | `Sec-Fetch-Site: cross-site` on queue and audio | PASS | 403 |
| 8g | Self-origin POST to /v1/captures; preflight | PASS | 403 / 403. Self-origin POST /v1/reviews: 201 (intended) |
| 8h | XSS title `<img src=x onerror=alert(1)>` in `/label?capture_id=` | PASS | Shown as text, 0 injected img elements, 0 dialogs. CSP `default-src 'self'; script-src 'self'`, `frame-ancestors 'none'`, `X-Frame-Options: DENY` |
| 9 | Existing suites | PASS on scratch merge | 1727 passed (merge conflict hand-resolved, see B1) |

## Concerns

**B1 (Blocker). Merge conflict with main in `app.py`; F17 guard is lost if main's version wins.** Scenario: merging PR #103 into main. Main's `_Guard` has only the Host check, an `/v1/events` Sec-Fetch-Site check and a blanket Origin check. It lacks the self-origin scoping and the Sec-Fetch-Site block for reviews, queue and audio, so /label would be refused or CSRF protection missing. Evidence: `git merge origin/main` conflicts at app.py:261. Owner: F17 developer (port `web.guard` into `_Guard`, keep the pure-ASGI form F6b needs, rerun browser checks and the suite).

**M1 (Minor). Re-capture of the same audio that fails analysis hides earlier gold.** Export groups captures by audio hash and uses the newest capture's signals. If the newest has none, the whole clip is skipped even though an older capture of the same audio was analysed and labelled. In my run 3 reviewed captures with the same audio as "Failed one" produced no gold row, only the line `no_signals: gold/7e3acb13a952adbc`. The DB keeps the reviews, so nothing is lost. Owner: F17/F11 (fall back to the newest capture that has signals).

**M2 (Minor). Deferred items still open:** S1 (stale clip keeps its old gold row on re-export into the same dir), N1-N5 from review.md. Not re-tested.

**M3 (Minor). Merged-state browser run not repeated.** The browser/API checks ran on the F17 branch alone, not on the hand-merged tree. Repeat after B1 is fixed.

## Not done
Human-timed labelling (T72, 10 clips under 5 minutes) is local-only with ears; the click count is 4-5 per clip.

## Re-test @ 22ab9a0 (main merged, `web.guard` inside F6b `_Guard`)

Full app, temp HOME, port 47895, fake notifier, headless Chromium, 17 seeded captures. Same drive as above.

| Case | Result | Evidence |
|---|---|---|
| Label 10 clips on /label | PASS | actions `[5,4,4,4,4,4,4,4,4,4]`, 0 external requests, 0 dialogs |
| Concurrent same-id reviews | PASS | 3 x 201 (same body), 5 x 409, one row |
| Failed analysis | PASS | 409 BAD_STATE, no rows, not in gold |
| Cross-origin evil.example / other local port / `Origin: null` | PASS | 403 / 403 / 403 |
| text/plain POST | PASS | 415 |
| Bad Host on reviews and /label | PASS | 421 |
| Sec-Fetch-Site cross-site/same-site on queue, audio, events | PASS | 403 each |
| Self-origin POST /v1/captures; preflight | PASS | 403; 403. Self-origin POST /v1/reviews 201 (1 row, as intended) |
| Another local page: no-cors text/plain fetch, CORS fetch, text/plain form POST, queue read, iframe | PASS | 0 rows written, reads blocked, iframe blocked |
| XSS title via `/label?capture_id=` | PASS | text only, 0 injected elements, no dialog; CSP and X-Frame-Options present |
| F6b disconnect | PASS | Holder A parked a 120 s poll and kept the lease (10 s). After its socket closed, B took the lease after 35.5 s (TTL 30 s + 5 s renew), not 120 s. Server stayed responsive |
| M1 export fallback | PASS | the clip shared by Audit green, Red 0, Red 1 and the failed re-capture now exports `gold/7e3acb13a952adbc, audit, 120, C major`; `failed analyses: 0` listed as lost |
| Export rows | PASS | 10 gold rows, all matching answers, nothing for unanswered clips |

Concerns: M2 (S1 stale-row carry-forward, N1-N5) stay as logged follow-ups. B1 and M1 closed. Human-timed labelling (T72) is still local-only.
