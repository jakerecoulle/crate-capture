# v2-extension plan (Dev A, ticket #124)

Spec: `draft-pragmatist.md` §1 to §5 and §7 A1 to A4; `implementation.md` D4 to D6 and D10; the look follows `mockups.html`.
Leader ruling (2026-12-29): the six defaults are approved. Status gains `live.song_beats`. GET `/v2/drops/{id}` returns 202 `{state: placing|waiting_for_recording}` while a drop is in flight. A duplicate comes back as 200 `state:"duplicate"`. `arranger_visible` is optional. The hotkey stays ⌃⇧S, shown as the real binding. E2E audio uses an oscillator that feeds the worklet only.

## Files
| File | What |
|---|---|
| `lib/drop-client.ts` (new) | `getStatus(base)` and `sendDrop(base, drop, wav, opts)`. The POST to `/v2/drops` sends `X-Drop-Id`, `X-Drop-Name`, `X-Drop-Source: chrome` and `X-Drop-At`. After a 20 s timeout the client polls GET `/v2/drops/{id}`. A `progress` callback reports `placing` and `waiting_for_recording`. `fetch` is injected. |
| `lib/messages.ts` (new) | The §5 copy, verbatim: `code → {say, fix, retry}`. |
| `lib/popup-state.ts` (new) | A pure view model, `viewFor(snapshot, now)`, covering every §4 state. |
| `lib/drops.ts` (new) | The v2 outbox, an IndexedDB database named `crate-capture-v2` (the v1 database is left untouched). Each record is in one of five states: waiting, sending, placed, failed or final. A drop older than 10 min is stale. |
| `entrypoints/background.ts` (rewritten) | Commands: record, stop, deliver, dropIn, retry and save WAV. Also the badge and the `__cc` test hooks. |
| `entrypoints/offscreen/main.ts` (trimmed) | A 310 s ring. Record/Stop on the mark controller. The 5:00 auto-stop timer runs here. A partial take is kept when the stream ends. Level and quiet-run metering. |
| `public/ring-worklet.js` | Adds the peak since the last query and the quiet run below −60 dBFS. |
| `entrypoints/popup/*` (rewritten) | The hardware unit from the mockups. It also has a "Pair phone · coming soon" entry. |
| `tests/e2e/fake_device.mjs` (new) | A scripted device on ports 47893 to 47911. |
| `tests/e2e/drop.spec.ts` (new) | Playwright with a temp profile and `--mute-audio`, always. |
| Deleted (A4) | The scraper and its selectors, meta, timeline-send, upload-health, the uploader, the v1 api, alerts, stale, the old badge and old popup view, the v1 outbox, the v1 e2e specs, their unit tests and the scrape fixtures. |

## Flow
1. Record: the offscreen document marks in. The SW stores `dropAt = song_beats` if Live is playing.
2. Stop (button, hotkey, the 5:00 cap or the stream ending): the WAV of [in, out) is written to a drops record in `waiting`.
3. `deliver` moves the drop through `sending`, then `placing` (once GET answers 202), then `placed`.
4. Outcomes:
   - A refused connection puts the drop back in `waiting`, behind "Drop in".
   - A retryable error moves it to `failed`, with Retry.
   - SILENT and the other permanent errors are final.

## Tests
- Unit: messages, popup-state, drop-client, drops, the worklet meter.
- E2E: the sequence recording → sending → placing → placed; offline → waiting → Drop in; each error code shows its exact text; the silence hint; the max-length auto-stop; the WAV and headers that the fake device receives.

Note for design: the mockups show "Device isn't in this set" as a separate state, but the extension can't tell it apart from a refused connection. Both show the single offline state, whose fix covers both causes (§5 trade-off).
