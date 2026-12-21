# F9 test plan: uploader + badge + popup

Written by assurance from the spec (§3.1 POST /captures, §3.4 outbox states, §6 F9, Amendments B1/B2, Wave 1 clarifications), `wave2-rulings.md` (A6, A9, A11) and the F3 review/assurance items handed to F9, before F9 code. Baseline code read: F3 `background.ts` (basic `drain`, `trackServiceHealth`, `raiseAlert`), `lib/outbox.ts`, `lib/upload-health.ts`. 2026-12-21.

Legend. Auto: **V** vitest + fake-indexeddb + fetch mock; **E** Playwright (local Chromium; CI `capture-e2e` where audio-independent); **M** manual on the user's Mac. Priority: **P0** = R1 / data loss / duplicate; **P1** = spec acceptance; **P2** = polish.
F9 owns `background.ts`, `popup/**`, `lib/{uploader,api,badge}.ts`. It takes over F3's `drain`/`upload`/`trackServiceHealth`; those F3 tests (F3-U90..U97, upload-health) must keep passing or be moved with a note.

## Acceptance mapped to cases

| AC (§6 F9) | Cases |
|---|---|
| Service down 10 min: every capture uploads exactly once, in order | F9-U10..U16, F9-I01 |
| Chrome restart with pending records delivered | F9-U20..U23, F9-E02 |
| 400/409/413/415 -> `dead` + Download WAV + Retry | F9-U30..U39, F9-P10..P13 |
| SW killed mid-upload: no duplicate | F9-U40..U46, F9-E03 |
| Badge: red/yellow count, grey pending count, grey `!` after 2 min, `OFF` when disarmed | F9-B01..B30 |
| Popup shows "calibrating" | F9-P20..P22 |
| B1: badge reads `/v1/status.needs_review` every 30 s and after every ack | F9-B10..B16 |
| F3 follow-ups: 422 handling/lastAlert, order after stale uploading, re-arm discards ring, persist() once | F9-U50..U55, F9-P30..P33 |

## R1 silent-failure paths (first; each must be loud, or provably impossible)

| ID | Silent path | Test | Expected | Auto | Pri |
|---|---|---|---|---|---|
| F9-R01 | Service unreachable and nothing tells the user (F3 assurance major). Badge "ON" while captures pile up | fetch rejects for N consecutive drains | At the threshold: `SERVICE_UNREACHABLE` alert + notification (once) + badge. See ambiguity G1 (spec says grey `!` after 2 min, F3 raises red `ERR` after 3 failures). Whichever is chosen, it must show within the stated time and never stay "ON" | V | P0 |
| F9-R02 | Alert raised once, then buried (notification dismissed, badge overwritten by `setBadge('ON')` from the next mark or `afterOut`) | Unreachable, then a new capture is marked | Badge keeps the unreachable state while pending > 0 and the alert is active; mark-out must not paint `ON` over it | V | P0 |
| F9-R03 | Dead capture invisible (a capture rejected 400/409/413/415/422 whose record then is not the "last capture") | Dead capture A, then good capture B | Popup still lists A as failed with Download + Retry; badge counts it (see G3); `lastAlert` set (F3 minor 3 / assurance concern 3) | V | P0 |
| F9-R04 | Duplicate upload creates a second service capture | SW killed between POST success and `transition(done)` (see U40..U46) | Re-POST of the same id returns 200 `duplicate:true`; treated as `done`, not an error, not an alert; service has one row | V+E | P0 |
| F9-R05 | `/status` unreachable or malformed => badge shows nothing (looks like "all clear") | `/status` 500, non-JSON, missing `needs_review`, `needs_review` negative/non-integer | Never empty-clean on error. Grey `!` (or keep last known with a stale marker). A schema-invalid body is an error, not zero | V | P0 |
| F9-R06 | Stale `/status` red count outlives the review | Count was 2 red, user reviews both, next poll returns 0 | Badge clears (not stuck); clearing happens only from a good poll | V | P0 |
| F9-R07 | Red review count masked by a lower-priority badge state (pending count, `ON`, `IN`) | Reds > 0 and pending > 0 and armed | Priority order is defined (G2) and red wins over grey pending and `ON`. Test every pair | V | P0 |
| F9-R08 | `OFF` shown while captures are unsent or reds exist | Disarmed, pending 2, reds 1 | Unsent/red state shown, not `OFF` (G2) | V | P0 |
| F9-R09 | Alarm lost (SW restart, `onInstalled` only registers once, browser update) so retries and `/status` polling stop | Clear alarms, restart SW (new context), no `onInstalled`/`onStartup` | Alarms are (re)created idempotently at every SW start (`alarms.get` then create). Retry resumes within 1 min | V | P0 |
| F9-R10 | Notification itself fails (`chrome.notifications.create` throws, permission revoked) | Mock throw | ERROR log and badge/popup still show the alert (F3-R09 holds for new code paths) | V | P0 |
| F9-R11 | Dead letter deleted by housekeeping | `sweep` with old dead records | `dead` records and their WAV are never auto-deleted (only `done` after 24 h). Dead never silently ages out | V | P0 |
| F9-R12 | Retry-forever on a non-recoverable response: 47 MB re-POSTed every minute for a 422 (F3 review 6) | 422 `AUDIO_MISMATCH` | -> `dead` immediately (current classify) AND visible (R03). Also: a 5xx/503 loop has no attempt cap but also no silent failure: user sees the alert (R01) | V | P0 |
| F9-R13 | Backoff makes retry so slow the user thinks it hung | 10 min outage, service returns | Upload resumes within a defined bound (see G4), and popup "Retry now" bypasses backoff | V | P1 |
| F9-R14 | Two retry engines (alarm + after-ack + popup Retry + startup) upload the same record concurrently | Fire drain 5 times in the same tick | One in-flight upload per record (CAS `pending->uploading`); the fetch mock sees exactly one POST per capture | V | P0 |
| F9-R15 | Badge text from F3 (`SIL`, `ERR`, `IN`, `ON`) vs F9 badge fights; last writer wins and hides a red | Interleave `raiseAlert`, `setBadge`, poll result | One badge renderer computes text from state (single source); F3 call sites routed through it | V | P0 |
| F9-R16 | A `dead` record whose WAV is gone (`AUDIO_MISSING`) offers Download that does nothing | Delete audio store entry | Popup says "audio lost" and explains; no dead button; alert raised | V | P1 |

## Unit and integration cases

### Retry, order, exactly-once (U10..U16, U20..U23, U40..U46, U50..U55)

| ID | Case | Setup / steps | Expected | Auto | Pri |
|---|---|---|---|---|---|
| F9-U10 | Outage then recovery, order preserved | 5 captures queued while fetch rejects (3 drains); then fetch OK | POSTs in `created_at` order; each id POSTed exactly once successfully; all `done` | V | P0 |
| F9-U11 | Head-of-line: older record stuck `uploading` (stale), newer `pending` (F3 review 7) | Record A `uploading` updated 3 min ago, B `pending` | A is reset and uploaded before B; or B waits. Capture order on the service equals mark order | V | P0 |
| F9-U12 | Retryable failure stops the drain (keeps order) | A gets 503, B pending | B not attempted until A succeeds (current behaviour) | V | P1 |
| F9-U13 | A `dead` record does not block later ones | A 400, B ok | B uploads in the same drain | V | P0 |
| F9-U14 | Partial: A dead and B pending during outage | mixed | After recovery B done, A stays dead | V | P1 |
| F9-U15 | Backoff schedule | 1st..8th failure | Delay grows to a cap; resets on first success; timer uses `chrome.alarms` (not `setTimeout`, which dies with the SW). Minimum alarm period of 30 s in packed builds is respected | V | P1 |
| F9-U16 | 10-minute outage simulated with fake timers | Advance clock 10 min with alarm ticks | Exactly one successful POST per capture; failure count and alert state consistent (no alert storm: one alert per outage) | V | P0 |
| F9-U20 | Restart with pending records | Seed IDB with pending + uploading(stale) + done + dead; start SW | pending drained; stale uploading reset then drained; done untouched; dead untouched | V | P0 |
| F9-U21 | `onStartup` and SW wake without startup event | Wake by alarm only | Drain runs (not only on `onStartup`) | V | P0 |
| F9-U22 | Restart while service is down | as U20, fetch rejects | Records remain `pending`; alert after threshold; no loss | V | P0 |
| F9-U23 | Large queue | 20 pending x ~50 MB (use 1 MB stand-ins + size assertion) | Audio read lazily one at a time (no `getAll` of audio); memory bounded | V | P1 |
| F9-U40 | SW killed after fetch resolves 202, before `transition(done)` | Throw/abort between the two; restart; sweep resets after 2 min | Re-POST returns 200 `duplicate:true` -> `done`; fetch mock saw 2 POSTs of the same id but the service stored one. No alert | V | P0 |
| F9-U41 | SW killed mid-body (fetch aborted) | Abort fetch | Record `uploading` -> reset -> uploaded once | V | P0 |
| F9-U42 | 200 `duplicate:true` body is `done`, and a 409 `ID_CONFLICT` (same id, different sha) is `dead` + red | mock | `duplicate` never produces a dead letter; conflict does and says "id reused" | V | P0 |
| F9-U43 | Stale threshold vs a genuinely slow upload | 47 MB over slow link taking > 2 min | A live upload is not reset and re-POSTed in parallel by the sweep of a second drain context. Defines G5 (heartbeat or longer stale window) | V | P1 |
| F9-U44 | Two SW instances / two drains (popup Retry + alarm) | concurrent | One POST per id (R14) | V | P0 |
| F9-U45 | Response lost after service committed (network drop after 202) | fetch rejects post-commit | Next attempt returns `duplicate`; ends `done` | V | P0 |
| F9-U46 | `uploading` record older than 2 min but meanwhile `done` by another context | CAS | `transition(uploading->pending)` fails for a `done` record; no regression of state | V | P0 |
| F9-U50 | 422 handling | `AUDIO_MISMATCH` body (retryable:true) | `dead`, alert with Download WAV; test on real response shape from `error.v1` | V | P0 |
| F9-U51 | Unknown status codes | 301, 401, 404, 429, 500, 502, 504, HTML body, empty body | Documented mapping: 4xx not in the list is `dead` or retry? (G6). 429 and 5xx retry; none silently drops | V | P1 |
| F9-U52 | `error.retryable` overrides | 503 with `retryable:false`; 400 with `retryable:true` | Follows body per current classify; assert and document | V | P1 |
| F9-U53 | 421 / 403 forbidden_origin (Host/Origin check, ruling A9; the spec text says lowercase `forbidden_origin`, schema is UPPER_SNAKE) | 403 `FORBIDDEN_ORIGIN` | Not retried forever silently: dead or misconfig alert naming the cause (service base URL wrong, extension id mismatch) | V | P0 |
| F9-U54 | Service base URL setting invalid (`serviceBase` not 127.0.0.1) | set `http://evil` | Rejected or warned in settings; uploads never go to a non-loopback host without explicit consent (manifest host_permissions only allows 127.0.0.1, so fetch fails: must show as config error not "unreachable") | V | P1 |
| F9-U55 | Multipart shape | inspect FormData | parts `meta` (JSON) and `audio` (filename `buffer.wav`, `audio/wav`); meta unchanged between attempts (same sha) | V | P0 |

### Dead letters, Retry, Download (P10..P13, U30..U39)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F9-U30..U33 | 400, 409, 413, 415 each -> `dead` with `last_error.code` = service code; red alert; notification | V | P0 |
| F9-U34 | `dead` -> Retry resets to `pending` (CAS from `dead`), attempts counter kept, `last_error` cleared only on success | V | P0 |
| F9-U35 | Retry on a record the service now accepts (413 after limit raised) -> `done` | V | P1 |
| F9-U36 | Retry on a still-failing record -> back to `dead`, no loop, alert refreshed not duplicated | V | P1 |
| F9-U37 | Retry of a record in `done` or `uploading` is refused (no double upload) | V | P0 |
| F9-U38 | Dismiss/delete a dead record: needs explicit confirm, shows size lost; never default | V | P0 |
| F9-U39 | Download WAV for a dead record gives the WAV from IDB (whole buffer and region), file lands in `crate-capture/` | E | P1 |
| F9-P10 | Popup lists dead captures: time, duration, error code + message in words, buttons Download WAV and Retry | V (jsdom) | P1 |
| F9-P11 | Popup lists > 1 dead capture (not only the last) and the pending count | V | P1 |
| F9-P12 | Messages are escaped (service error `message` containing `<img onerror>`) | V | P0 (XSS in extension page) |
| F9-P13 | Retry button disabled while `uploading`; shows result | V | P2 |

### Badge (B01..B30). Single pure function `badgeFor(state)` is the unit under test.

State inputs: armed, in-mark, pending count, dead count, last status poll (ok / error / age), reds, yellows, unreachable-since, alert code.

| ID | Case | Expected (per spec; ordering gaps in G2) | Auto | Pri |
|---|---|---|---|---|
| F9-B01 | reds=2 | text `2`, red background | V | P0 |
| F9-B02 | reds=0, yellows=3 | `3`, amber | V | P0 |
| F9-B03 | reds=0, yellows=0, pending=2 | `2`, grey (G7: pending vs `ON`) | V | P1 |
| F9-B04 | unreachable > 2 min | grey `!` | V | P0 |
| F9-B05 | disarmed, nothing else | `OFF` | V | P1 |
| F9-B06 | armed, all clear | empty/`ON` (G2) | V | P1 |
| F9-B07 | reds=2, yellows=5 | `2` red (red wins, not 7) | V | P0 |
| F9-B08 | counts >= 100 | `99+` or `99`; never overflows to garbled text; > 999 and non-number | V | P1 |
| F9-B09 | Table test: every combination of {armed, disarmed} x {reds 0/1} x {yellow 0/1} x {pending 0/1} x {dead 0/1} x {unreachable y/n} x {status poll ok/err} | Matches a documented precedence table; no combination yields an empty or `ON` badge while reds/dead/unreachable exist | V | P0 |
| F9-B10 | Poll cadence | Alarm every 30 s hits `GET /v1/status`; `periodInMinutes: 0.5` honoured in the built manifest (Chrome minimum 30 s) | V | P1 |
| F9-B11 | Immediately after an upload ack (done) the badge refreshes without waiting 30 s | V | P1 |
| F9-B12 | Poll while SW restarts between polls | State read from storage, not memory | V | P0 |
| F9-B13 | `/status` slow (hang) | fetch timeout (e.g. 5 s) via AbortController; counts as a failed poll | V | P0 |
| F9-B14 | `/status` shape drift (extra fields ok; `needs_review` missing from an old service) | Treat as error (R05), validated with `contracts/schemas/status.v1.json` via ajv against the examples | V | P0 |
| F9-B15 | Poll failure vs upload failure: both feed the unreachable timer; one success of either clears? (G8) | V | P1 |
| F9-B16 | After `unreachable` clears, red/yellow counts come back on next successful poll, not only after 30 s idle | V | P1 |
| F9-B20 | SILENT_CAPTURE `SIL` red badge persists until the next good capture and is not wiped by the 30 s poll showing 0 reds (silent captures never reach the service count) | V | P0 |
| F9-B21 | `ERR` alert badge (F3 codes) is not wiped by the poll | V | P0 |
| F9-B22 | Badge accessibility: tooltip (`setTitle`) explains the state text in words ("2 red captures need review") | V | P2 |
| F9-B30 | Reds cleared by a review in Live (F14, `review.changed`): badge drops within 30 s | I (with fake service) | P1 |

### Popup (P20..P33)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F9-P20 | `calibrating` visible when service says `calibrating:true` (from `/health`, or result) | popup shows "calibrating: green is not yet verified" prominently | V | P1 (R1: user decision) |
| F9-P21 | Service says `calibrating:false` or unknown (service down) | no stale "calibrated" claim; unknown shown as unknown | V | P1 |
| F9-P22 | Source of `calibrating` is defined and covered (see G9) | V | P1 |
| F9-P23 | Review list: yellow/red captures with reason codes (from `GET /v1/captures?needs_review=true&limit=50`) and name | V | P1 (B2 says F9 owns the review list) |
| F9-P24 | Review list when service is down: says "service unreachable", does not show an empty list as "nothing to review" | V | P0 |
| F9-P25 | Settings: service URL, mark offset (`mark_offset_ms` is also read by `markOffsetMs()`), persists, validates number, takes effect without reload | V | P2 |
| F9-P30 | popup calls `navigator.storage.persist()` at most once per popup open; `estimate()` per tick (F3 followup) | V | P2 |
| F9-P31 | Re-arm while a live ring exists (F3 review 10): confirm or visible note before discarding up to 180 s | V | P1 |
| F9-P32 | Popup open for 1 hour: no listener/timer leak; `setInterval` cleared on `unload`; refresh rate does not hit the service every 1 s (only SW storage) | V | P2 |
| F9-P33 | Popup render with every combination of F3 status fields (armed other tab, in mark, muted, alert, last capture null) | V | P1 |

## Integration (neighbours)

| ID | Case | Neighbours | Expected | Auto | Pri |
|---|---|---|---|---|---|
| F9-I01 | Real F6 service (TestClient/uvicorn on a free port) with the extension uploader logic run in node (vitest with real fetch) | F6 | 3 captures during service stop/start -> 3 service rows, `capture.state` final once pipeline stub inserts; duplicate re-POST -> 200 duplicate | S | P0 |
| F9-I02 | Contract: every request/response the uploader sees is valid against `capture-meta`, `error`, `status`, `capture` schemas (examples + a live F6 response) | F0/F6 | ajv pass | V | P0 |
| F9-I03 | Origin: browser-sent request carries `chrome-extension://kgbhjcpfldnmldjocipmbjbfhdpebhef`; F6 accepts. Wrong extension id -> 403 -> surfaced (U53) | F6 (A9) | E (service stub) | P1 |
| F9-I04 | `needs_review` counts from F6 after the stub emits a red `ANALYZER_UNAVAILABLE` insert | F6 stub | Badge red 1 within 30 s of upload; dismissed Inbox item keeps counting (ruling A6) | S | P0 |
| F9-I05 | Stub-pipeline warning (ruling A10): `/status` shows a warning while stub; popup should show it, otherwise the user trusts a stub | F6 | popup warns "stub pipeline" | V | P1 |
| F9-I06 | F3 capture -> F9 upload with timeline + samplette block from F10 | F3,F10 | uploaded meta is byte-identical to the stored outbox meta | E | P1 |
| F9-I07 | F8/F14 later: `review.changed` clears count | F8/F14 | (wave 3; placeholder) | - | - |

## E2E (Playwright, local; audio-independent where possible to run in CI)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F9-E01 | Fake service on a free port, killed for 10 min of fake time (or 2 min real with shortened constants via a test hook), 3 captures marked | Alert + badge in-window; after restart: exactly 3 POSTs accepted, in order, popup shows all sent | E | P0 |
| F9-E02 | Browser context closed with pending records and reopened on the same profile | Delivered once on startup; no loss | E | P0 |
| F9-E03 | Kill the SW (CDP `ServiceWorker.stopWorker`) mid-upload with a slow fake server | One stored capture on the fake server (duplicate id returns 200 dup) | E | P0 |
| F9-E04 | Fake server returns 413/415/400/409 | Popup shows dead items with Download + Retry; Download produces a valid WAV (sha matches meta) | E | P0 |
| F9-E05 | Badge text and colour read via `chrome.action.getBadgeText/BackgroundColor` for each state | exact | E | P1 |
| F9-E06 | Capture-e2e CI viability: tests that need real audio carry `@local-only` (follow F3 ruling); the above (E01-E05) must not need audio and run on `ubuntu` under xvfb | CI | P1 |

## Bench requirements (`.team/features/F9/bench.md`, owner: developer; assurance re-runs)

1. Outage matrix: service down 10 min with 3 captures, restart Chrome mid-outage, SW killed mid-upload: counts of POSTs, final rows, order (script output).
2. Retry/backoff timing table: failure number -> delay; time from service recovery to delivery (p50/p95 over 10 trials) must be reported.
3. Time from service death to the visible alert (badge + notification); measured, compared to the spec (2 min) and the F3 threshold (3 failures).
4. Badge latency: from `/status` change to badge change (<= 30 s + epsilon) and from upload ack to badge.
5. Memory of the SW during a 50 MB upload (no full-buffer copies beyond one `ArrayBuffer` + `Blob`); popup open with 20 dead records.
6. Real service on the Mac (F6 on 47823): one real capture, then `kill -9` the service mid-POST; show the retry and the single row.
7. `wxt build` output size and manifest diff (permissions unchanged except what F9 needs; list any added).
8. State what was NOT measured (real quota exhaustion, branded Chrome, SW eviction timing on macOS).

## Manual (user's Mac, F20 or earlier)

| ID | Steps | Expected |
|---|---|---|
| F9-M01 | Stop the service (launchctl), capture twice, wait 3 min | Red/grey alert visible, notification, popup lists 2 waiting; start service: both sent, badge clears |
| F9-M02 | Quit Chrome fully with a pending capture, relaunch | Sent within 1 min of startup |
| F9-M03 | Real yellow capture reviewed in Live | Badge count drops within 30 s |
| F9-M04 | Real storage quota failure (F3 followup) | red `STORAGE_QUOTA` and nothing half-written |

## Ambiguities and spec gaps for the leader

- **G1.** Service-unreachable signal: F3 raises red `ERR` + notification after 3 consecutive failures (~3 min). Spec (F9 AC) says grey `!` after 2 min. Which wins? Assurance recommends red and loud (R1) at <= 2 min, with grey `!` as the steady-state display. Also: does the notification repeat (hourly) while still down?
- **G2.** Badge precedence is unspecified across `IN`, `ON`, `SIL`, `ERR`, `OFF`, review counts, grey pending and grey `!`. Need one ordered table. Assurance proposal: ERR/SIL (capture-path alert) > red count > unreachable `!` > yellow count > `IN` > pending count > `ON` > `OFF`. And `OFF` must not hide reds or unsent captures.
- **G3.** Do `dead` captures count in the badge? They are the worst silent failure (the user's sample is not in Live). Recommend yes: red count includes dead.
- **G4.** Retry/backoff schedule is unspecified (F3: flat 1-minute alarm). Need the maximum delay after service returns, and whether backoff exists at all. A 30 s minimum alarm period applies.
- **G5.** Stale `uploading` threshold is 2 min, but a 47 MB upload on a slow disk or a busy service may exceed it, causing a parallel re-POST (safe thanks to `duplicate`, but wasteful). Heartbeat or longer window?
- **G6.** Status mapping for codes not in {400,409,413,415,422}: 401/403/404/429/301. Assurance proposes 403/421 = dead-config-error with loud alert; 429 and 5xx = retry.
- **G7.** "Grey pending count" vs F3's `ON`: is pending shown while armed? Does count include `uploading`?
- **G8.** Do successful `/status` polls clear the unreachable state, or only a successful upload? (Only upload leaves "unreachable" stuck when no captures are pending.)
- **G9.** Where does the popup get `calibrating`? `/health.calibrating` (spec §3.1) vs result's `calibrating` per capture. Needs one source and a default when the service is down.
- **G10.** Sound/“last known” counts: when the service is unreachable, should the badge show the last known red count with `!`, or only `!`? (Proposal: `!`, grey, plus last known in the popup.)
- **G11.** Ordering guarantee wording "in order": by `created_at` (mark-out time) or mark-in? Two captures with equal `created_at` ms: tiebreak by id (uuidv7 sorts by time), already in `listRecords`.
- **G12.** `done` blob retention is 24 h; `dead` retention is unbounded. Disk cap / user-visible size? (IDB quota with `unlimitedStorage` is finite by disk.)
- **G13.** Ruling A9 wants Origin/Host checks in F6; the §3.1 error code `forbidden_origin` is lowercase in text but schema is UPPER_SNAKE (A11). F9 tests use UPPER.
- **G14.** Is the review list in the popup in F9 (B2: yes) and what does tapping an item do (open `/label`)? Not specified.
- **G15.** F3's tests on `drain`/`upload` live in `tests/unit/outbox.test.ts` and `upload-health.test.ts`; F9 modifies the code they cover. Who updates them (B2 says F9 owns the files)?
