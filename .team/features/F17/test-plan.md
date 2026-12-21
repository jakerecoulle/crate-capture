# F17 test plan: reviews + labeling page (`/reviews`, `/label`, `crate-golden export`)

Written from the spec before any F17 code. Author: assurance. Date 2026-12-21.
Sources: charter (R1 top priority; user decisions: ~100 labelled songs, >= 30 gold greens before green counts as verified, calibrating badge, 1-in-5 audit, option A octave cap, labels come from normal use), implementation.md (§3.1 `/reviews` `/label` `/label/queue` `/captures/{id}/audio/{clip|buffer}`, §3.2 `review/1`, §4.5 audit, §4.6 gate, §6 F17, M3/Q7), wave2-rulings (F6 A6 `needs_review`, A9 Host/Origin; F11 A1, A12 dedupe by audio sha, A14 export resolves verdict-only reviews to absolute values, A15 gold sources; "F17 `/label` origin allow-list: a follow-up for F17"), followups (F9: popup opens `/label?capture_id=`), `contracts/schemas/review.v1.json`, `store/migrations/001_init.sql` (`reviews` table already exists, owned by F17), `golden/labels.py` (strict readers), `api/health.py` (`/status.audit`, `needs_review`).

F17 is where **truth enters the system**. Everything R1 claims ("verified") rests on these rows. The failure modes are: a label the user did not give (silver or service output laundered into gold), a verdict resolved to the wrong absolute value (`double` of what?), a review that clears a flag without an answer, a skipped audit that counts as passed, and an unauthenticated web page that lets any site on the Mac write labels or drive the service.

## Safety rules for this plan
- All tests use a tmp HOME, a tmp library and a service on an ephemeral port. No test touches the user's Ableton folders (Music or Preferences) or real captures. `labels.csv`, `silver.csv`, `snapshots.jsonl` are copied to a tmp dir; a test asserts the repo's committed files are byte-identical after the suite.
- Browser tests use headless Chromium (Playwright, already used by `capture-e2e`) against the tmp service, with a mocked/fake `AudioContext` for timing assertions. Listening checks are **local-only** and done by the user.

Type key. **unit** = pytest pure functions (resolution, queue order, export). **integration** = pytest + TestClient / real uvicorn on tmp HOME. **e2e** = Playwright page + real service. **CI** = ubuntu job. **local-only** = human ears or macOS.

## R1. Paths to a wrong label or a laundered "verified" (run first)

| T-id | Case | Steps / expected | Type |
|---|---|---|---|
| T01 | Skip never clears `needs_review` or an audit | `POST /reviews` with `skip/skip`: 201 (or 200) but the capture stays in `?needs_review=true`, audit stays set, `/status.needs_review` unchanged, no gold row exported. A partial answer (BPM answered, key skipped) on a capture with a yellow key leaves it needing review (A1). | integration, CI |
| T02 | Review never changes the stored result | After any review, `captures.level`, `result.level`, reasons, clip color/name events are byte-identical; `/captures/{id}` differs only in `needs_review`/`audit` flags. A wrong green stays recorded as green so the gate can count it. | integration, CI |
| T03 | Audit wrong is counted and loud | Audit review `wrong`/`double`/`half`/`relative` on a green: `/status.audit.wrong_green` increments (also for the key verdicts `wrong` and `relative`); `last_errors` or a status banner field shows it; `crate-capture doctor` (F15) reports it; a `review.changed` event goes out. Suggested loudness in A4. | integration, CI |
| T04 | Verdict resolution table (A14) | Export resolves each verdict to absolute values from the stored result: `correct` -> shown `bpm.value`, `double` -> 2x, `half` -> 0.5x, `wrong` + `true_bpm` -> `true_bpm`, `wrong` without `true_bpm` -> **no gold row** (unresolvable, listed in the export report), `skip` -> nothing; key: `correct` -> `key.value`, `relative` -> relative major/minor of `key.value` (C major <-> A minor, enharmonic spelling normalised), `wrong` + `true_key` -> that. Property test over all 24 keys and a BPM range; a table test per verdict. | unit, CI |
| T05 | "Shown value" is unambiguous | For a yellow `EST_OCTAVE` result (value 85, runner-up 170, name `85 BPM? (170)`), `double` resolves to 170 (2 x `bpm.value`), not 2 x `warp_bpm`; for `OCTAVE_AMBIGUOUS` 85.7 -> 171.4. The page shows the number the verdict will resolve to next to each button. | unit + e2e, CI |
| T06 | Gold only from a human answer | Property: for every exported gold row there is a stored review with a non-skip verdict from a source in `{needs_review, audit, label_page, apply}` and that review_id. No gold row from silver prefill, metadata, service result or an unreviewed capture. | unit, CI |
| T07 | Silver never leaks into gold | Samplette tempo/key prefill is shown on the page as "Samplette says 85" and goes to `silver.csv` (source `samplette`) only. Pressing Save with an untouched prefill is not possible without an explicit "Use this" click; Enter or auto-advance never submits. A bulk "confirm all" does not exist. e2e: keyboard-only path asserts each save needs a distinct deliberate action. | e2e, CI |
| T08 | Apply label policy | A `source=apply` review is stored; export writes a gold row for it only when it carries a user-chosen value (`true_bpm`/`true_key` or non-`correct` verdict), per leader answer A3 (F14 A3). A bare Apply of a service result gives no gold row. | integration, CI |
| T09 | Export never writes calibration state | Running reviews and export never changes `thresholds.toml`, `baseline.json` or `/health.calibrating`. `calibrated=true` stays a leader commit after G3 (>= 30 gold greens). | integration, CI |
| T10 | Export output passes F11's strict readers | Export to tmp, then `crate-golden eval` on that tmp corpus: exit 0 or "provisional", never exit 2. Round trip for every verdict type. A deliberately corrupted row proves the reader rejects it. | integration, CI |
| T11 | Conflicting and repeated labels | Same capture reviewed twice with different answers: both stored, latest `labeled_at` wins in export, warning printed (F11 rule). Same `review_id` re-posted: one row (T20). Two captures with the same audio sha: one gold row (F11 A12). | integration, CI |
| T12 | Atonal and unresolvable cases | Key verdict "no key" (atonal): exported as `none` (F11 A6); a green key on it counts as wrong-green downstream. Test the page offers "no key". | unit + e2e, CI |
| T13 | Origin allow-list (the F17 followup) | See section S. A foreign web page must not be able to write reviews, redeliver, dismiss, or read captures/audio. | integration, CI |
| T14 | Label page audio matches what the service scored | Click grid starts at the **analysed** first downbeat (`downbeat.anchor_s`, falling back to the first beat) so the user can hear a wrong downbeat; if the grid started at 0 a wrong downbeat could not be judged. The BPM candidate used for each metronome is the displayed number, the same one the verdict resolves to. | e2e, CI + local-only (ears) |

## R. `POST /reviews`

| T-id | Case | Expected | Type |
|---|---|---|---|
| T20 | Idempotent by `review_id` | Same body twice -> 201 both, same `review_id`, one row, one `review.changed` event. Same id with a different body -> 409 `REVIEW_CONFLICT`, first wins, no change (A7). | integration, CI |
| T21 | Schema validation | Every `contracts/examples/valid/review.*.json` -> 201 (against a seeded capture / existing path). Every invalid example and: missing `source`, bad enum, `true_bpm` 0, negative, NaN/Infinity (JSON), string, > 400 or < 20, `true_key` not one of the 24 names, both `capture_id` and `path` null, extra unknown field ignored, body > 64 KB -> 413, non-JSON -> 400/415. All errors `error.v1` with UPPER_SNAKE codes. | integration, CI |
| T22 | Unknown capture | `capture_id` not found -> 404 `NOT_FOUND`; nothing stored. | integration, CI |
| T23 | Capture state | Review of a capture not yet analysed (`received`, `analyzing`) -> 409 `BAD_STATE` (no result to review). `inboxed`, `dismissed`, `inserted`, `insert_failed` accepted. | integration, CI |
| T24 | `path`-based review (Apply, F14) | `path` must be absolute, exist or not (the file may be gone), no `..`; stored; export of a path-only review needs a result/snapshot for that file else no gold row and listed as unmatched. | integration, CI |
| T25 | Both `capture_id` and `path` | Capture id wins; path ignored and noted. | integration, CI |
| T26 | Clears flags correctly | `needs_review` clears only when each non-green dimension has a non-skip verdict (A1); `audit` clears on a non-skip answer for the dimensions shown; a later `wrong` verdict does not "un-review" it. `needs_review` stays correct in `/status` red/yellow counts after each case. | integration, CI |
| T27 | Events | 201 appends `review.changed {capture_id}` to the log (observers get it, no ack needed); device list refresh within 2 s. Two reviews -> two events. | integration, CI |
| T28 | Persistence | Reviews survive service restart and an F15 upgrade (additive migration); `reviews` table untouched by pipeline reruns. A re-analysis (new analyzer version) does not erase old reviews, and export keys the label to the analyzer version's snapshot (F11 A19). | integration, CI |
| T29 | Concurrency | 20 parallel posts of 5 distinct reviews each on the same capture: all stored, no deadlock, flags consistent, counts exact (SQLite CAS/transactions). | integration, CI |
| T30 | Review of a capture whose clip was dismissed | Allowed; Inbox dismissal does not erase the need for review (F6 A6). | integration, CI |
| T31 | `/status.audit` math | `n` = count of audit reviews, `wrong_green` per T03 definition; the Clopper-Pearson reporting stays in F11. Counts equal rows after restart. | integration, CI |

## S. Security of `/label`, `/reviews` and the audio route (the origin allow-list followup)

The current rule (§3.1) allows only the pinned extension origin when an `Origin` header is present, so the page's own `fetch` would be rejected and, worse, a loosened rule could let any website drive the service. Browsers send `Origin` on every cross-origin POST, and a page on another site can make requests to `127.0.0.1`.

| T-id | Case | Expected | Type |
|---|---|---|---|
| T40 | Page's own origin works | `Origin: http://127.0.0.1:47823` and `http://localhost:47823` on `POST /v1/reviews`, `GET /v1/label/queue`, `GET /v1/captures/{id}/audio/...` -> allowed. | integration, CI |
| T41 | Foreign origin blocked | `Origin: https://evil.example`, `http://127.0.0.1:9999`, `http://localhost.evil.com`, `null` (sandboxed iframe), `file://`, and a different chrome-extension id -> 403 `FORBIDDEN_ORIGIN` on `/reviews`, `/redeliver`, `/dismiss`, `/analyze`, `/captures*`, audio, `/label/queue`. Nothing written. | integration, CI |
| T42 | DNS rebinding | `Host: evil.example` or `Host: 127.0.0.1:1234` -> 421 (F6 A9), including on `/label` and static assets. | integration, CI |
| T43 | Simple-request CSRF | `POST /reviews` with `Content-Type: text/plain` or `application/x-www-form-urlencoded` (a no-preflight cross-site request) -> 415; only `application/json` accepted. A real browser test: a page on a second local origin tries `fetch(no-cors)` and the review count stays 0. | integration + e2e, CI |
| T44 | No permissive CORS | Responses carry no `Access-Control-Allow-Origin: *`; preflight `OPTIONS` from a foreign origin gets no allow headers. The extension's host-permission path still works (F9 uploader tests unchanged). | integration, CI |
| T45 | Page cannot be framed | `Content-Security-Policy: frame-ancestors 'none'` (and `X-Frame-Options: DENY`); a test page that iframes `/label` is blocked (clickjacking a "Confirm"). | integration + e2e, CI |
| T46 | CSP and no external loads | CSP `default-src 'self'`; script via nonce or same-origin file; page works with the network blocked, loads nothing from a CDN or font host (R7, no tracking). e2e asserts zero requests to non-127.0.0.1 hosts. | e2e, CI |
| T47 | XSS via metadata | Titles/artists/reasons from Samplette (user-controlled by a third party) like `<img src=x onerror=alert(1)>`, `"><script>`, `javascript:` and unicode controls render as text (`textContent`); no script runs; same for the popup link params. | e2e, CI |
| T48 | Path traversal and ids | `GET /captures/..%2f..%2fetc/audio/clip`, `%00`, over-long ids, valid uuid of another capture's file, `buffer` vs `clip` only; unknown kind -> 404; file path derived only from the DB, never from the URL. | integration, CI |
| T49 | Audio Range handling | Valid ranges 206 with correct `Content-Range`; invalid, reversed, multiple, beyond EOF -> 416 or 200; HEAD works; a 50 MB buffer streams without loading into memory (RSS bound); the audio route also enforces T40/T41. | integration, CI |
| T50 | Query parameters | `/label?capture_id=` with junk (`'`, `<`, very long, unknown id) -> a clear "not found" message, no stack trace, no reflection of the raw value into HTML. | integration + e2e, CI |
| T51 | Service bound to loopback | Still `127.0.0.1` only (no new listener); `/label` unreachable on a LAN address (try the machine's LAN IP). | local-only |

## L. Label page behaviour

| T-id | Case | Expected | Type |
|---|---|---|---|
| T60 | Loads offline, no build step | `GET /label` returns one HTML (+ same-origin assets); renders the queue with the service only. | e2e, CI |
| T61 | Queue order | `needs_review` items first (red before yellow, then oldest first, A6), then audits (greens with `audit=true`), then unlabeled captures with metadata prefill (newest first). Deterministic for fixed data; reviewed items drop out; no duplicates across groups. | integration, CI |
| T62 | Queue contents and limits | `/label/queue` returns capture ids, level, reasons, candidates, metadata prefill, audio URLs; paginated (50); stable cursor so labeling does not reorder the page mid-click; 1000-capture queue responds < 500 ms. | integration, CI |
| T63 | Metronome per candidate | One click track per BPM candidate plus x2 and /2 of the shown value; switching candidates keeps position; click tempo error < 0.1% over 60 s (scheduled with `AudioContext.currentTime`, not `setTimeout`). Mocked-clock test of the scheduler: beat times equal `anchor + k*60/bpm`. | unit (JS) + e2e, CI |
| T64 | Drone per key candidate | Tonic frequency from the key name (A4 = 440 Hz; C = 261.63 Hz in one fixed octave), all 24 keys and enharmonics; mode shown in text; mute and volume; drone never starts without a user gesture (autoplay policy) and stops when switching or leaving. | unit (JS) + e2e, CI |
| T65 | Loop | `clip.wav` loops seamlessly (no gap > 20 ms in the buffer-source loop); loop points equal the clip; the metronome stays in phase across loops (clip length not an integer number of beats). | e2e, CI + local-only (ears) |
| T66 | Buttons | correct, x2, /2, tap, pick candidate, type value, relative key, "no key", downbeat ok/not ok, skip; each posts the T04 body; keyboard shortcuts documented and not collidable (no shortcut for "correct" that auto-advances without showing the next item loaded). | e2e, CI |
| T67 | Tap tempo | 4+ taps -> median interval estimate rounded to 0.1; taps spaced > 2 s reset; fewer than 4 taps posts nothing; outputs outside 20-400 rejected; one fat-finger tap cannot post. | unit (JS), CI |
| T68 | Typed values | Same validation as T21 in the UI; comma decimals (`87,5`) normalised or rejected (F11 reader rejects commas, T10). | unit (JS), CI |
| T69 | Failed save | Network error on POST: item stays, message, same `review_id` retry (T20). The page never advances on failure. | e2e, CI |
| T70 | Missing audio | `clip.wav` 404 / deleted / unreadable: item shown with "audio missing", can be skipped, cannot be confirmed (no listening, no label). | e2e, CI |
| T71 | Multiple tabs | Two tabs on the same queue: both can review; the second gets the item removed on refresh; duplicate saves are idempotent. | e2e, CI |
| T72 | Time bench | Ten clips labeled in < 5 min (A8): automated proxy asserts <= 6 user actions per clip on the happy path; the timed run is local-only with the user, recorded in `bench.md`. | e2e, CI + local-only |
| T73 | Accessibility basics | Buttons are real `<button>`s, focus order, labels, no color-only level cues (text "RED"/"YELLOW" too). | e2e, CI |
| T74 | Popup link | `/label?capture_id=<id>` from F9 popup opens that item first; unknown id handled (T50). | e2e, CI |
| T75 | Page and device agree | Needs-review count on the page equals `/status.needs_review` equals the device list (F14) for a seeded mix. | e2e, CI |

## X. `crate-golden export`

| T-id | Case | Expected | Type |
|---|---|---|---|
| T80 | Writes gold, silver, snapshots | From a seeded DB: gold rows per T06; silver rows only from Samplette metadata on captures with no gold label for that dimension (source `samplette`); signals copied from the stored `analysis-<n>.json` into `snapshots.jsonl` keyed by analyzer version, no re-extraction (a test patches the estimators to raise if called). | integration, CI |
| T81 | Idempotent and atomic | Run twice: identical files, no duplicate rows. Kill mid-write: old files intact (tmp + rename), no partial row. Existing manual rows in `labels.csv` preserved. | integration, CI |
| T82 | Dry-run and report | `--dry-run` prints counts: gold greens, gold total, silver, unresolved verdicts, unmatched paths, conflicts. Report line "gold greens N of 30 needed" (a count, not a calibration claim). | integration, CI |
| T83 | Which captures | Only captures with a result and a snapshot; `ANALYSIS_FAILED`/stub results (no signals) give labels but no snapshot and are listed; green-only counting in the report uses the **stored** level (T02). | integration, CI |
| T84 | Clip identity | `clip_id` aligns with F11 (audio sha per F11 A12); two captures of the same region dedupe; a capture re-analysed with a new analyzer version adds a snapshot, keeps one label. | integration, CI |
| T85 | Hash of unlabelled greens | Unreviewed greens are not exported as correct. Test: 30 greens, 0 reviews -> 0 gold greens, "provisional". | unit, CI |
| T86 | Refuse unsafe output | Output dir outside the repo `service/golden/` without `--out`; read-only target -> exit 2 with a message. Never writes into the library or into any Ableton folder. | integration, CI |
| T87 | Wrong-green accounting end to end | Seed 30 greens, 29 correct, 1 audited wrong: export -> `crate-golden eval` reports 1 wrong-green of 30 (3.3%); gate math unchanged by F17. Seed a wrong octave class and a relative key: counted wrong (F11 A16, charter wording). | integration, CI |

## Cross-feature

| T-id | Case | Type |
|---|---|---|
| T90 | F6: `/status.needs_review` and `audit` counts follow reviews; `review.changed` appears in `/events` for observers and inserter; `reviews` table schema from 001_init matches what F17 writes (no new migration unless needed, and then additive). | integration, CI |
| T91 | F14: device Needs review / Audit / Apply post bodies accepted; F14 A3 (Apply) and A2 (audit Confirm) answers reflected; device list drops reviewed items on `review.changed`. | e2e, CI |
| T92 | F9: badge falls after reviews on the page (within one alarm tick, 30 s). | e2e |
| T93 | F11: exported corpus runs G1-G7; `golden` stays in `ci-ok`'s needs; committing an export that adds a wrong-green requires `accept --force-with-reason` (A9). | integration, CI |
| T94 | F12: results for `/analyze` and captures use the same scorer; a review of an `/analyze` path result uses `path` and the cache key. | e2e |
| T95 | F15: upgrade keeps reviews; `doctor` shows audit wrong_green. | e2e |
| T96 | Docs: `docs/` describes labeling (what each button means, what counts as gold) and the origin rules; `docs/calibration-report.md` states how many gold greens exist and that silver is never counted. | CI (doc lint) |

## Open questions for the leader

1. **A1. When does a review clear `needs_review`?** Suggested: when every non-green dimension (bpm, key, downbeat, system) has a non-skip verdict; a skip never clears; the audit flag clears when the shown dimensions are answered with non-skip.
2. **A2. Origin allow-list design (followup).** Suggested: keep the extension origin; add the service's own origins (`http://127.0.0.1:<port>`, `http://localhost:<port>`) for `/v1/reviews`, `/v1/label/queue`, audio GETs and `/label`; require `Content-Type: application/json` on POSTs; keep the Host check (421); no CORS headers; `frame-ancestors 'none'` and a strict CSP on `/label`. No token in the page (loopback + origin + JSON is enough for a single-user local tool); revisit if the leader wants defence in depth.
3. **A3. Apply labels.** Same as F14 A3. Suggested: a bare Apply is not a label; Apply with a user-chosen value is gold (`apply`).
4. **A4. Loudness of an audited wrong green.** Suggested: `/status.audit.wrong_green > 0` produces a red banner on the device and popup ("a green was wrong: do not trust green"), `doctor` warns, and one macOS notification (F13) once per new wrong-green. R1 says a wrong green is the worst event; it should not be a number buried in `/status`.
5. **A5. What `double` and `half` multiply.** Suggested: the fused `bpm.value` (the number the user sees next to the button), never `warp_bpm`; the page prints the resulting number on the button.
6. **A6. Queue order inside needs_review.** Suggested: red before yellow, oldest first within a level (oldest waits longest); failed inserts first.
7. **A7. Same `review_id`, different body.** Suggested: 409 `REVIEW_CONFLICT`, first wins.
8. **A8. 10 clips in under 5 minutes.** Suggested: judged by the user on a real set (local-only) plus the automated proxy of <= 6 actions per clip; if the user takes longer, tune the page rather than relax the acceptance.
9. **A9. `unlabeled with metadata prefill` items.** Suggested: prefill is displayed as a suggestion only; a gold row needs the explicit "Use this" or typed value; silver rows are written for unlabeled dimensions regardless.
10. **A10. `clip_id` for export.** Suggested: audio sha256 of `clip.wav` (matches F11 A12 dedupe), with the capture id kept in a side file for traceability.
11. **A11. Reviews for a path with no capture** (Apply). Suggested: store, export only when a snapshot for that file exists; otherwise list as unmatched. No gold row without signals the gate can re-score.
12. **A12. `needs_review` for analysis failures.** Suggested: stay needs-review until the user reviews or redelivers a fixed analysis; they never produce gold rows (no value to compare).
