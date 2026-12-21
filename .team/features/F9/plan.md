# F9 plan: uploader + badge + popup

Branch `team/f9-uploader` (from main 7c5ccfa, F3 merged). Inputs: spec §3.1/§3.4/§6 F9, B1, B2, wave2-rulings (F9), test-plan.md, F3 follow-ups.

## Files

| File | Owner | Change |
|---|---|---|
| `lib/api.ts` | F9 (new) | `postCapture`, `getStatus`, `getHealth`, `listReviews`; timeouts via AbortController; strict `/status` validation (`needs_review` ints ≥ 0, else error) |
| `lib/uploader.ts` | F9 (new) | `createUploader(deps)`: `drain()`, `retry(id)`, `acknowledge(id)`; moved from F3 `background.ts` `upload`/`drain`/`trackServiceHealth` |
| `lib/badge.ts` | F9 (new) | pure `badgeFor(BadgeInput) → {text, color, title}`; precedence table |
| `entrypoints/background.ts` | F3 → F9 (B2) | wires uploader, single `renderBadge()` replaces every `setBadge(...)`, alarms, popup messages, settings |
| `entrypoints/popup/**` | F3 → F9 (B2) | dead list (Download WAV, Retry, Dismiss alert), pending count, review counts + list, calibrating, stub warning, settings, persist() once |
| `tests/unit/uploader/**` | F9 (new) | vitest: uploader, badge, api, popup render |
| `tests/e2e/uploader.spec.ts` | F9 (new file; see D10) | outage + order, SW killed mid-upload, browser restart, dead + Retry + Download, badge readback. No audio needed (captures injected) → runs in CI |

F3 files untouched: `lib/outbox.ts`, `lib/upload-health.ts`, `tests/unit/*.test.ts`, `tests/e2e/capture.spec.ts` (must stay green).

## Data flow

```
mark out → offscreen putCapture (IDB) → SW afterOut → uploader.drain()
alarm "outbox" 1 min ─┐
alarm "status" 30 s ──┼→ poll /v1/status + /v1/health → storage.serviceStatus → renderBadge()
SW start / onStartup ─┘        └ status ok && pending > 0 → drain()
drain: reset orphan `uploading` → claimNext (oldest) → POST → classify → transition → next | stop on retryable
every outcome → uploadHealth (F3 reducer, red SERVICE_UNREACHABLE after 3) → renderBadge(); done → poll status (B1 "after every ack")
```

## Badge precedence (ruling, highest first)

1. unresolved red alert: `lastAlert` (`ERR`), or last capture SILENT (`SIL`); red.
2. unacknowledged dead letters: `N!`, red.
3. `IN` (green) while a mark is open (leader D5 ruling: transient, user-initiated).
4. needs_review: red count (red bg), else yellow count (amber). `99+` cap.
5. calibrating dot: idle text + `•` (grey).
6. idle: pending count `↑N` grey if any waiting; else `ON` / `OFF` (grey).

`title` always explains the state in words, including "review count unknown" when `/status` failed.

## Decisions (R1-safer reading; for the morning review)

- **D1 orphan uploads.** Drain is single-flight per SW and only the SW uploads, so any `uploading` record seen at drain start is an orphan of a killed worker. Reset it to `pending` at once (not after 2 min). Keeps order (U11) and avoids the parallel re-POST of a slow upload (G5). The service dedupes the re-POST (200 `duplicate`).
- **D2 retry schedule (G4).** No exponential backoff: the 1-min alarm retries, and the 30 s status poll triggers a drain as soon as `/status` answers. Recovery after an outage is ≤ 30 s. Localhost connection refusals are cheap.
- **D3 unreachable (G1, G8).** Keep F3: red `SERVICE_UNREACHABLE` after 3 failed uploads, one notification. Also: `/status` failing for ≥ 3 min in a row raises the same alert (once), so a down service is reported when nothing is pending. A good poll or upload clears it.
- **D4 `/status` errors (R05, G10).** A failed or schema-invalid poll never shows counts as zero. The badge keeps its other state, its title says "review count unknown", the popup says so. Last good counts are kept but labelled stale.
- **D5 IN vs counts.** Leader ruling (after review): IN is transient and user-initiated, so it outranks the review count. Order: red alert > dead letters > IN (only while a mark is open) > needs_review > calibrating > idle.
- **D6 dead letters (G3).** Dead counts on the badge until acknowledged in the popup ("Dismiss"). Dismiss keeps the record and its WAV (no deletion in v1; deleting data is a user decision). Retry = CAS `dead → pending` + drain; refused from any other state.
- **D7 status mapping (G6).** F3 `classifyResponse` stays: 400/409/413/415/422 and any body with `retryable:false` (incl. F6's 403 `FORBIDDEN_ORIGIN`, 421 `MISDIRECTED`) are dead; 5xx/429/network retry. Dead 403/421 get a message naming the likely cause (extension id / service URL).
- **D8 settings (U54).** Service URL must be `http://127.0.0.1:<port>` (the manifest's host permission covers only 127.0.0.1, so `localhost` would fail as CORS); anything else is refused in settings. Mark offset: integer -500..500 ms.
- **D9 calibrating (G9).** Source: `GET /v1/health.calibrating`, polled with `/status`. Unknown (service down) shows "calibration state unknown", never "calibrated".
- **D10 e2e files.** Ownership lists `tests/unit/uploader/**` only; the brief asks for e2e. New files only: `tests/e2e/uploader.spec.ts` (CI), `uploader.bench.spec.ts` (BENCH=1) and `uploader.f6.spec.ts` (real F6, env-gated). No F3 file touched.
- **D11 fetch timeouts.** Upload 4 min (below Chrome's 5-min event limit), status/health 5 s.
- **D12 review list (G14).** Popup lists up to 20 `needs_review` captures (level, name, reasons) from `GET /v1/captures?needs_review=true&limit=20`. Clicking opens `/label`. Unreachable → "service unreachable", never "nothing to review".
- **D15 alert conditions (review B1/B2 rulings).** New file `lib/alerts.ts` (F9-owned lib). Alerts are a set keyed by code with sources; `/health` decides reachability (3 failed polls → SERVICE_UNREACHABLE); counts survive failed polls. This supersedes D3 (time-based poll alert) and D4 (counts hidden on error). Dead letters are `N!` + a notification, not an alert condition (S5). `OUTBOX_FAILED` after 3 failed drain runs (S1).
- **D16 deferred (review S3).** No per-record attempt cap, no skip-the-head and no backoff while `/status` is OK: each conflicts with "exactly once, in order" or risks loss. The alert names the last error code. Decision for the leader/user.
- **D17 STATUS_UNAVAILABLE (review N1 ruling).** 3 consecutive `/status` failures while `/health` answers → red condition, one notification; only a good `/status` clears it. Alert codes are listed in `lib/alert-codes.ts` (new F9 file), guarded by a source-scanning test. `docs/capture-notes.md` (F3) still lists only the F3 codes; the alert-code list is the source of truth.
- **D14 F3 alert bug fixed.** F3 cleared every `lastAlert` on re-arm and on a good capture, which silently hid an active `SERVICE_UNREACHABLE` (and `uploadHealth.alerted` then blocked a new one). Now only a good answer from the service clears it (test-plan R02).
- **D13 persist().** Popup requests `persist()` once per open; `estimate()` on refresh (F3 follow-up). Popup refreshes every 1 s from SW storage only; the service is hit by the SW poll, never per tick.

## Tests

Unit (`tests/unit/uploader/`): uploader (U10–U16, U20–U22, U30–U37, U40–U46, U50–U53, U55, R12, R14), badge table (B01–B09 + every pair, R07/R08, B20/B21), api (`/status` validation R05, B13 timeout, contract examples), popup render (P10–P12 escaping, P20/P21, P24).
E2E (`uploader.spec.ts`, CI-safe): E01 outage + order, E02 browser restart, E03 SW killed mid-upload, E04 dead + Retry + Download, E05 badge.

## Bench

Fake service with switchable failure modes + Playwright; outage matrix, recovery latency (10 trials), alert latency, badge latency, SW memory during a 50 MB upload, build size and manifest diff. Real F6 run if the F6 branch starts locally.
