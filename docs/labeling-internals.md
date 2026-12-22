# Labelling internals (F17, for engineers)

The user guide is [labeling.md](labeling.md). This page has the rules, export and browser security.

Open `http://127.0.0.1:47823/label` (or the link in the extension popup). The page loops the captured clip,
clicks a metronome on the analysed grid and can play a drone of each key candidate. Your answers become the
gold labels the calibration gate (F11) uses, so the rules are strict.

## Order of the queue
1. Needs review: failed inserts first, then red, then yellow; oldest first.
2. Audits: about 1 in 5 greens while calibrating; oldest first.
3. Unlabelled captures, newest first.

## Buttons (keyboard)
| Button | Key | Meaning |
|---|---|---|
| Play loop | Space | Loop `clip.wav`; the accented click is the analysed beat 1 |
| Click at ... | | Metronome at the shown BPM, x2, /2 or another candidate (listening aid only) |
| Drone | | Tonic of a key candidate (C4-B4, A4 = 440 Hz) |
| BPM Correct / x2 / /2 | C / D / H | The shown value, twice it, half of it. The button shows the number |
| Pick, Tap, Type | T | Another tempo. Tap needs 4+ taps; a pause > 2 s starts over |
| Key Correct / Relative | K / R | The shown key or its relative major/minor |
| Pick key, No key | N | Another key; "No key" labels the clip atonal (`none`) |
| Downbeat OK / wrong | O / X | Is the accented click on the real beat 1? |
| Save | S | Enter never saves. Needs the clip played and at least one answer |
| Skip | Right arrow | Nothing is sent |

Unanswered parts are sent as `skip`. A skip never clears a review.

## What counts as gold
- Only an answer you gave. Samplette's tempo/key are shown as "Samplette says ..." and are used only
  if you click "Use this"; otherwise they go to `silver.csv`, which is never gated.
- `double` means 2 x the shown value (never the warp BPM); `relative` means the relative of the shown key.
- `wrong` without a value is stored but gives no gold row.
- An Apply in Live counts only for what you changed (x2, ÷2, another value or key, relative, no key). A bare Apply, or "correct" with the shown value attached, is not a label and clears nothing (F14 A3). Re-sending the same answer with a new id is stored once.
- An answer that contradicts what was shown (e.g. "wrong" with the shown value) is refused
  (`REVIEW_INCONSISTENT`).
- If any review calls a green result wrong, the service raises `AUDIT_WRONG_GREEN` (red notification,
  `/status.last_errors`, `/status.audit.wrong_green`). The stored result stays green so the gate counts it.

## Export
`crate-golden export [--db PATH] [--out DIR] [--dry-run]` writes `labels.csv`, `silver.csv` and
`snapshots.jsonl` (default: the repo's `service/golden`). It copies the stored signals and only exports
analyses stamped with the pinned estimator stamp. It never writes `baseline.json`, `BASELINE.sha256` or
thresholds: blessing the new corpus is `crate-golden accept` in a PR with the golden-signoff label.

## Browser security
- `/label` and its files: CSP `default-src 'self'`, no inline script, `frame-ancestors 'none'`,
  `X-Frame-Options: DENY`. Nothing loads from the internet.
- The page's own origin (`http://127.0.0.1:47823`, `http://localhost:47823`) may call only
  `POST /v1/reviews`, `GET /v1/label/queue`, `GET /v1/captures/{id}` and its audio. Any other `Origin`
  (except the extension) gets 403 `FORBIDDEN_ORIGIN`.
- Requests marked `Sec-Fetch-Site: cross-site` or `same-site` to reviews, the queue, audio and the event
  log are refused, so another website cannot use `<audio src>` or a no-cors fetch.
- `POST /v1/reviews` takes `application/json` only (415 otherwise). No CORS headers are ever sent.
- The Host check (421) stops DNS rebinding.
