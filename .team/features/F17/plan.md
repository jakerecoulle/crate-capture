# F17 plan: reviews + labeling page + `crate-golden export`

Branch `team/f17-reviews`. Author: developer. 2026-12-21.

**Rulings.** Written before `wave3-rulings.md` had an F17 section, using the test plan's suggested A1-A12
(R1-safe readings, marked **[D#]**). The F17 rulings landed later (merged from main) and accept A1-A12 and
F14 A3 as suggested; one stricter choice remains: the service's own origins are allowed only on the page's
routes, not everywhere (D7).

## Files

| File | What |
|---|---|
| `service/src/crate_capture/reviews.py` | Pure-ish domain: validate `review/1`, consistency checks, `shown` snapshot, flag clearing, verdict resolution, wrong-green, `audit_stats`, queue builder |
| `service/src/crate_capture/api/reviews.py` | `POST /v1/reviews` |
| `service/src/crate_capture/api/label.py` | `GET /v1/label/queue`, `GET /label`, `GET /label/{label.mjs,core.mjs,label.css}` |
| `service/src/crate_capture/web/__init__.py` | origin/fetch-site guard used by app.py, security headers, static file table |
| `service/src/crate_capture/web/{label.html,label.mjs,core.mjs,label.css}` | the page (no build step, no CDN) |
| `service/src/crate_capture/golden/export.py` | `crate-golden export` |
| `golden/cli.py` | +`export` subcommand (3 lines) |
| `app.py` | guard: replace the 2 origin checks by one call to `web.guard()` (~6 lines) |
| `api/health.py` | `/status.audit` from `reviews.audit_stats()` (~5 lines) |
| `scoring/rules.py`, `docs/confidence.md`, `test_rules_table.py` | register `AUDIT_WRONG_GREEN` (system, red) |
| `contracts/schemas/review.v1.json` | additive optional `atonal: boolean` (T12) + one valid example |
| `docs/labeling.md` | buttons, what counts as gold, origin rules |
| tests | `service/tests/unit/reviews/**` (pytest), `service/tests/unit/reviews/core_test.mjs` (node, run by pytest) |
| bench | `scripts/bench/label_bench.mjs` (Playwright, local), `.team/features/F17/bench.md` |

## `POST /v1/reviews`

1. Content-Type must be `application/json` -> else 415 `UNSUPPORTED_MEDIA_TYPE` (T43). Body > 64 KB -> 413
   `TOO_LARGE`. Not JSON / NaN / Infinity -> 400 `BAD_REQUEST`.
2. Schema `review/1` -> 400 `INVALID_REVIEW`. Extra: `true_bpm` finite in [20, 400]; `skip` + a value ->
   400; `atonal` needs `key_verdict=wrong` and no `true_key`; `path` without `..` segments.
3. Target: `capture_id` wins over `path` (path kept, response notes it, T25). A path-only review whose
   realpath equals some capture's `clip.wav` is attached to that capture **[D1]**. Unknown capture -> 404.
   No result yet (`received`, `analyzing`, `analysis_failed`) -> 409 `BAD_STATE` (T23).
   `source=audit` on a capture whose stored level is not green -> 409 `BAD_STATE` **[D2]**.
4. Consistency with the **shown** result (T05, A5: `double`/`half` multiply `bpm.value`, never `warp_bpm`),
   tolerance 2% (the gate's): `correct`+`true_bpm` must be ~ shown; `double`/`half`+`true_bpm` ~ 2x / 0.5x;
   `wrong`+`true_bpm` ~ shown -> contradiction; key likewise (`relative` + `true_key` must be the relative).
   Contradiction -> 400 `REVIEW_INCONSISTENT` **[D3]** (a fat-fingered label never reaches gold).
5. One transaction (`BEGIN IMMEDIATE`): same `review_id` + same normalised body -> 201, no new row/event;
   different body -> 409 `REVIEW_CONFLICT`, first wins (A7). Insert row; stored body = normalised posted
   fields + `_shown` `{level, bpm, bpm_candidates, key, levels per dim, analyzer_version, result_ref}`, so
   export resolves against what the user saw even after a re-analysis (T28). Recompute flags; append
   `review.changed` (capture reviews only: the event needs a capture id).
6. After commit: `hub.notify()`; if this review makes a green capture wrong for the first time ->
   `record_error("AUDIT_WRONG_GREEN")` (`/status.last_errors`) + `raise_alert(level=red)` (F13).
7. Never touches `result`, `level`, `state`, events of type insert (T02).

**Flags (A1) [D4].** Answers accumulate over all reviews of a capture (latest non-skip per dimension).
`needs_review` clears when every non-green dimension is answered: bpm/key by a non-skip verdict, downbeat
by `downbeat_ok` present, system (no verdict field) by both bpm and key answered. `audit` clears when bpm
and key are answered. Flags only ever clear; a skip never clears (T01, T26).

**Wrong-green [D5].** A review on a capture whose shown level was green with `bpm_verdict` in
{wrong,double,half}, `key_verdict` in {wrong,relative}, `atonal`, or `downbeat_ok=false` (F11 A7), from
**any** source (R1-safe: more alerts). `/status.audit = {n: captures with a non-skip audit review,
wrong_green: captures with any wrong-green review}`; counted per capture, never per row.

## Queue `GET /v1/label/queue?limit=50&cursor=&capture_id=`
Order (A6): group 0 `needs_review` (insert_failed first, red before yellow, oldest first), group 1 audits
(oldest first), group 2 unlabelled captures with a result (no non-skip answer yet; newest first). Keyset
cursor (opaque base64 of the last sort key) so reviewed items dropping out never skip others. `capture_id`
puts that item first, or returns `focus: {error: NOT_FOUND}` (no reflection, T50). Item: id, group, level,
state, reasons per dim, bpm {value, warp_bpm, candidates, level}, key {value, candidates, level},
downbeat {level, anchor_s, beats_per_bar}, display names, prefill {tempo, key} (Samplette, shown as a
suggestion only), audio {url, available}, clip_len_s.

## Page `/label`
Static HTML + ES modules, CSP `default-src 'self'; script-src 'self'; style-src 'self'; media-src 'self'
blob:; connect-src 'self'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`,
`Referrer-Policy: no-referrer`. All text via `textContent`.
- Loop: `clip.wav` fetched and decoded, `AudioBufferSourceNode.loop`.
- Metronome: click at clip time `anchor + k*60/bpm` (k may be negative), scheduled ahead with
  `AudioContext.currentTime` (25 ms tick, 100 ms lookahead), so it stays in phase across loops. One choice
  per candidate plus x2 and /2 of the shown value; the button text shows the number it resolves to.
- Drone: tonic sine (C4 = 261.63 Hz, A4 = 440) per key candidate; mode in text; mute/volume; only after a
  gesture; stops on item change.
- Answers: BPM correct / x2 / /2 / pick candidate / tap (>= 4 taps, median, reset after 2 s) / type;
  key correct / relative / pick / select / no key; downbeat ok / not ok; Save; Skip (local, posts nothing).
  `core.mjs` maps a chosen number to the verdict the server accepts (same 2% rule).
- Samplette prefill shows "Samplette says 85" with a "Use this" button; never pre-selected [D6] (T07).
- Save is enabled only after the clip was played (no listening, no label; T70) and at least one answer.
  Save ignores keyboard-synthesised clicks (Enter/Space on a focused button); `s` is the save key. No
  auto-submit, no "confirm all". After a save the next item loads and keeps playing (the context is
  unlocked), so the happy path is: play, correct, correct, downbeat ok, save = 5 actions, then 4.
- Failed save: item stays, message, same `review_id` on retry (T69).

## Origin allow-list (`web.guard`, the F17 follow-up) [D7]
- Host check unchanged (421).
- `Origin` allowed: the extension, plus `http://127.0.0.1:<port>` and `http://localhost:<port>` **only**
  on `/v1/reviews`, `/v1/label/*`, `GET /v1/captures/{id}[/audio/*]` and `/label*`. Anything else 403
  `FORBIDDEN_ORIGIN` (includes `null`, `file://`, other ports, other extension ids).
- `Sec-Fetch-Site: cross-site|same-site` -> 403 on `/v1/events` (unchanged), `/v1/reviews`,
  `/v1/label/*` and audio (no-cors `<audio src>` / `fetch(no-cors)` from another site carries no Origin).
- No CORS headers ever. JSON-only POST (415) kills simple-request CSRF.

## `crate-golden export` [D8]
`crate-golden export [--db PATH] [--dir golden] [--out DIR] [--dry-run]`. Reads the DB read-only
(`mode=ro`) and the library read-only.
- Gold row per clip: merge all of the clip's reviews per dimension (latest non-skip wins, conflicts
  warned). Resolve against `_shown` (T04): correct -> value, double -> 2x, half -> 0.5x, relative ->
  relative key, wrong+value -> value, wrong without value -> unresolved (listed), atonal -> `none`.
  Source map: needs_review -> `review`, audit -> `audit`, label_page -> `label_page`, apply -> `apply`
  but only the dimensions with a user-chosen value (a value, or a verdict other than correct) (F14 A3).
- `clip_id = gold/<sha256(clip.wav)[:16]>`; two captures of the same audio share one clip (A12).
- Snapshot: `signals` copied from the stored result (no re-extraction). Stamp = `result.analyzer_version`
  plus `signals.estimators`; it must contain all six stamp keys and equal the **pinned** stamp, otherwise
  the clip is listed as `stale` and nothing is written for it (a stale row makes `eval` exit 2, T10).
  **Interface requirement for F12:** stamp `analyzer_version` with `snapshot.pinned_stamp()`.
- Silver: Samplette tempo/key for exported clips, only for dimensions without a gold label.
- Existing rows of other clips and `source=user` rows are kept; rows for exported clips are replaced.
  Writes `.part` + rename, snapshots first, labels last. Never writes `baseline.json`, `BASELINE.sha256`
  or thresholds (T09); the next step is `crate-golden accept` (golden-signoff).
- Default target is the repo `service/golden`; anything else needs `--out`; refuses the library, any
  Ableton folder and unwritable targets (exit 2). Report: counts, unresolved, unmatched paths, stale,
  conflicts, "gold greens N of 30 needed" (stored level).

## Tests (map to test-plan ids)
pytest, all on tmp HOME: T01-T06, T08-T13 (unit/integration parts), T20-T31, T40-T50 (HTTP level, incl.
Origin/Sec-Fetch/Content-Type attacks, framing headers, CSP, traversal, Range), T61-T62 (order, cursor,
1000-capture timing), T80-T87 (export round trip through `crate-golden eval` on a tmp corpus, idempotent,
atomic, dry-run, refuse unsafe out, repo golden files byte-identical after the suite). node (via pytest):
T63 scheduler beat times, T64 tonic frequencies, T67 tap, T68 typed values, verdict mapping.
Playwright (local script, `scripts/bench/label_bench.mjs`): T07 keyboard path, T43 no-cors from a second
origin, T45 iframe blocked, T46 no external requests, T47 XSS, T60, T69, T70, T72 action count + time.

## Bench
Seed 10 synthetic clips (click tracks at known BPM in a tmp library, real uvicorn on an ephemeral port),
label them through the page in headless Chromium, count actions per clip and wall time; record in bench.md.
The real listening run (ears) stays local-only with the user.
