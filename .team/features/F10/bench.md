# F10 bench: Samplette scraper + track timeline

2026-12-21, branch `team/f10-scraper`, macOS (Darwin 25.5), Node + vitest 5.1.2 + jsdom.
**No live scraping anywhere.** samplette.io was not opened: the leader ruled that the agent builds synthetic fixtures and real saved pages are a user follow-up. Nothing in the tests, scripts or CI contacts the site.

## 1. Fixtures (all SYNTHETIC)
Hand-built on 2026-12-21 to resemble a Samplette sample page; not saved from the site. They prove the scraper matches *my guess* of the markup, not the real one (test plan G14). See `extension/tests/fixtures/pages/README.md` for how the user replaces them.

| File | Size | Fields present | Expected warnings |
|---|---|---|---|
| p1-full | 1.6 kB | all 6 | none |
| p2-no-keytempo | 1.5 kB | title, artist, year, id | `no_key`, `no_tempo` |
| p3-no-year | 1.6 kB | all but year ("Unknown") | `no_year` |
| p4-unicode | 1.8 kB | all 6 (NFC, NBSP, entities, CJK, emoji, RTL, `E♭ major`) | none |
| p5-metadata-dialog-closed | 1.4 kB | title, artist, year, id | `key_tempo_not_loaded` |
| p6-layout-changed | 0.8 kB | none match | all six `no_*` + `layout_changed` |
| p7-empty-no-player | 0.6 kB | none | all six `no_*` + `layout_changed`; no track event |
| p8-hostile | 1.7 kB | markup-as-text title, `170-175` tempo | `tempo_unparsed` |
| p9-non-player-heading (review B3) | 0.7 kB | h1/h2 + a YouTube link, no player | all `no_*` + `layout_changed`; no track |

Each has a `.expected.json` compared with `toStrictEqual`, and each block validates against the `samplette` part of `capture-meta.v1.json` (ajv).

## 2. Tests
```
cd extension && npx vitest run        # 17 files, 243 tests, all pass (F10: 5 files, 143 tests)
npx tsc --noEmit                      # clean
npx wxt build                         # content-scripts/samplette.js 13.4 kB
```
Manifest after build: `content_scripts: [{matches: ["*://*.samplette.io/*","*://samplette.io/*"], all_frames: false, run_at: "document_idle"}]`; `host_permissions` unchanged (`http://127.0.0.1/*`).

Selector hit table (p1): title/artist/year/youtube_id = primary; key/tempo = label scan inside the dialog. A test forces the fallbacks (h2 title, generic YouTube iframe, "Year" label) and gets identical output.

## 3. Event lag (DOM change -> `send()`)
`F10_BENCH=1 npx vitest run tests/unit/scrape/bench.test.ts --silent=false`, real timers, real MutationObserver, 30 SPA swaps, 3 runs:

| run | p50 | p95 | max | messages |
|---|---|---|---|---|
| 1 | 156.7 ms | 164.9 ms | 165.2 ms | 31 for 31 tracks |
| 2 | 158.1 ms | 164.7 ms | 171.3 ms | 31 |
| 3 | 155.9 ms | 158.5 ms | 167.1 ms | 31 |

Design value: debounce 50 ms + confirm hold 100 ms = 150 ms, < the 250 ms guard (ruling A3). **Not measured:** the content script -> service worker -> offscreen relay (warm or cold SW); that adds to the above before the frame is stamped. The audio switch itself comes after the DOM change (the new video must load), so the stamp should fall between the DOM change and the audio change, but this is unverified on the real site (needs F10-E01 / M01).

Exactly one `track` message per SPA next-sample (31/31); none during 300 ms quiet periods; 200 churn mutations -> 0 extra events (unit T03).

## 4. Observer overhead
`scrape()` on a 5,043-node page: p50 0.95–0.97 ms, p95 1.06–1.91 ms. It runs at most once per 50 ms burst plus one confirm scrape per track change, so it stays well under the 50 ms main-thread budget (T14).

## 5. Parse tables (R04, R05, R06)
- Tempo: 8 valid forms -> exact numbers; 18 rejects -> null + `tempo_unparsed` (`8.5`, `170-175`, `85,5`, `~85`, `0`, `-5`, `N/A`, `—`, `1e3`, `850`, `''`, `fast`, `85 / 170`, `19.9`, `401`, `Infinity`, `NaN`, `85.`). Range 20..400.
- Key: all 24 project keys round-trip; 17 tonic spellings × major/minor/`m` map to the project spelling (C Db D Eb E F F# G Ab A Bb B), plus Cb/E#/B#/Fb; every output matches `key_name`. Rejects -> null + `key_unparsed`: `D` (no mode), `DM`, Open Key, Camelot, `Unknown`, `H minor`, modes, `Dmaj7`.
- Year: 4 digits in 1000..now+1; `1972-1974`, `c. 1972`, `72`, `19720`, `2028` -> null + `year_unparsed`.

## 6. Does Samplette seek within videos? (F21 input)
**Not determined: unknown.** I could not observe the live site (ruling: no live access for the agent), and I don't know from other sources whether Samplette jumps inside a video (for example a "skip to the sample" control, or starting at an offset).

What F10 does about it:
- The watcher notices a seek when the embed is **reloaded** with a different `start=`/`t=` and the same video id. It adds `seek_observed` to the samplette block (so it reaches the service) and keeps a counter in `chrome.storage.local['samplette:observations']` (`{tracks, seeks, last_seek_at}`). Tested in unit S02.
- A seek done through the YouTube IFrame API (`seekTo` via postMessage) does **not** change the iframe URL. It is invisible from the top frame, and the ruling forbids touching the iframe. **Only F21 can see those seeks.**
- **How the user settles it (M04, about 2 minutes):** arm a Samplette tab and use the site normally for about 10 samples, including any skip or jump controls. Then run `chrome.storage.local.get('samplette:observations', console.log)` in the extension's service-worker console. `seeks > 0` means yes. `seeks == 0` only rules out reload-style seeks, so the user should also note whether the audio ever jumped within one video.
- Until then the R1 position is unchanged: phase-jump splitting plus the drift rules keep an unseen seek at yellow or red (spec §6 F21 note).

## 7. Not measured
Real Samplette markup (all fixtures synthetic); logged-in vs anonymous views; layout drift over time; mobile layout; SW cold-start relay lag; Playwright E-series (E01, E02 build part done, E03 unit part done, E04); the playback rate (cross-origin iframe, G5, not readable from the top frame); non-English UI.

## 8. Re-run after review fixes (2026-12-21)
- `npx vitest run`: 19 files, 259 passed and 2 skipped (the bench). The F10 tests alone: 159 passed. `npx tsc --noEmit` is clean.
- Lag: p50 163.3 ms, p95 166.6 ms, max 166.8 ms; 31 messages for 31 swaps. scrape() takes 0.96 ms (p50) on 5,043 nodes.
- B1 adds a second seek-like observation. `observations.title_changes_same_id > 0` on the real site means Samplette swaps videos without reloading the embed. That is the same API path a seek would take, so it is a strong hint for F21.
