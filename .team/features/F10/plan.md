# F10 plan: Samplette scraper + track timeline

Author: F10 developer, 2026-12-21. Branch `team/f10-scraper` (from main 7c5ccfa).

## Files (all F10-owned, plus one shared devDependency)
| File | What |
|---|---|
| `extension/lib/selectors.ts` | The only place with Samplette selectors: per field a `primary` and `fallback` list, plus label words for the label scan. `SCRAPER_VERSION = 1`. |
| `extension/lib/scrape.ts` | Pure functions: `scrape(doc, url) -> ScrapeResult`, parsers `parseTempo`, `parseKey`, `parseYear`, `youtubeIdFromUrl`, `cleanText`, `pageUrl`; `TrackWatcher` (debounce, hold, emit decisions). No DOM writes, no network, no clicks. |
| `extension/entrypoints/samplette.content.ts` | WXT content script. `matches: *://samplette.io/*, *://*.samplette.io/*`, top frame only (`allFrames: false`), `document_idle`. MutationObserver -> `TrackWatcher` -> `chrome.runtime.sendMessage(TimelineMessage)`. |
| `extension/tests/fixtures/pages/*.html` + `*.expected.json` | Synthetic fixtures (see below). |
| `extension/tests/unit/scrape/*.test.ts` | vitest, `@vitest-environment jsdom`. |
| `extension/package.json` / lock | **+ `jsdom`, `@types/jsdom` devDependencies** (F3-owned file; additive, dev only). **Leader signed off 2026-12-21.** |
| `extension/lib/timeline-send.ts` | (review B4) `seqSource`, `isNewer`, `makeSender`: monotonic seq per message, retry keeps its seq. |
| `extension/lib/meta.ts`, `extension/entrypoints/background.ts` | (review B4, leader ruling) `TimelineMessage.seq?`; the background serialises timeline messages per tab and drops seq <= last applied. Small edits to F3/F9 files, flagged. |

## Interfaces
```ts
// scrape.ts
export interface ScrapeResult { meta: SampletteMeta; sources: Record<Field, 'primary'|'fallback'|'label'|'none'>;
  playerPresent: boolean; ytStart: number | null; dialog: Element | null; }
export function scrape(doc: Document, url: string): ScrapeResult;      // never throws
export class TrackWatcher {                                             // one per page
  constructor(opts: { send(m: TimelineMessage): void; debounceMs?: number /*50*/; holdMs?: number /*100*/ });
  poke(snapshot: () => ScrapeResult): void;   // call on every mutation burst
  leave(url: string): void;                   // pagehide / route out of the player
  observations: { seeks: number; idChangesWithSameTitle: number };
}
```
Message sent is F3's `TimelineMessage` unchanged: `{type:'timeline', event:{kind:'track', youtube_id, title, artist}, samplette}`.

## Data flow
mutation burst -> first scrape 50 ms after the first mutation (leading-edge delay, not a trailing debounce) -> `scrape()` -> compare track identity (`youtube_id`, else `title|artist`) with the last emitted track:
- new identity -> one `track` message (event fields frozen for that track);
- same identity but the samplette block changed (dialog opened later, seek observed) -> same frozen event + new block. F3's `normalizeTimeline` collapses it (same id and title), so it refreshes the block without a boundary;
- player gone (identity null after a track) -> a "left" message: event with null fields, block with nulls and `no_sample_loaded`. This replaces any stale block (R12/T20) without needing F3 changes.

## R1-safer choices for the gaps (leader: "take the R1-safer reading, log each")
- **G1 hosts**: `samplette.io` + subdomains, top frame only (leader ruling). No host_permissions change.
- **G2 dialog**: key/tempo read only if already in the DOM. Dialog absent but a "Metadata" button present -> null + `key_tempo_not_loaded`. Never click.
- **G3 ranges**: tempo 20..400 BPM, plain number with optional `BPM`; anything else (`~85`, `85,5`, `170-175`, `1e3`, `0`, `N/A`) -> null + `tempo_unparsed`. Year: 4 digits, 1000..now+1; else null + `year_unparsed`.
- **Key**: tonic `A-G` + `#/b/♯/♭`, mode `major|maj|minor|min|m` (case-insensitive except a bare `m`). Normalised to the project spelling (C Db D Eb E F F# G Ab A Bb B). No mode, Camelot, Open Key, `Unknown` -> null + `key_unparsed`.
- **G4 spanning regions**: one block per message; F3 keeps the latest. Recommend F7 ignore samplette metadata when `REGION_SPANS_TRACKS` (follow-up to F7/F12; not F10's file).
- **G5 playback rate**: the YouTube iframe is cross-origin and off-limits (ruling); not filled. Recorded in bench.
- **G6 page_url**: origin + path; query and hash dropped.
- **G7 `Artist - Title`**: split only when no artist node is found, on the first ` - `; adds `artist_from_title`.
- **G8 labels**: English only (`Key`, `Tempo`, `BPM`, `Year`, `Released`).
- **G9 rapid skips**: any id present at the confirm scrape (100 ms after the first scrape) is emitted; intermediate ids can be emitted too. The final id is never lost.
- **G10 seek finding**: the watcher counts same-id iframe `src` changes with a different `start`/`t` (a seek by reload) and adds `seek_observed` to the block; the counter is stored in `chrome.storage.local['samplette:observations']`. Seeks done through the YouTube JS API inside the iframe are invisible from the top frame (F21).
- **G11**: only `track` is sent.
- **G12**: handled by the "left" message (non-null block with nulls), no F3 change needed.
- **R02 stale title**: id changed but title equals the previous track's -> hold up to 150 ms; still equal -> emit with title/artist/key/tempo null + `meta_inconsistent`.
- **R03 stale dialog**: on a new track, if the dialog is the same DOM node with the same key/tempo text as for the previous track -> null + `key_stale`/`tempo_stale`.
- **T12 no id yet**: hold 150 ms for the id; then emit with `youtube_id:null` + `no_youtube_id`. A later id for the same title only refreshes the block (frozen event).
- **Boundary lag**: the 50 ms delay plus the 100 ms hold delay the frame stamp by about 150–170 ms (bench) after the DOM change; the audio change comes later still (the new video has to load), so the stamp lands between the DOM change and the audio change. Measured in bench.

## Warnings vocabulary
`no_title no_artist no_year no_youtube_id no_key no_tempo layout_changed key_tempo_not_loaded tempo_unparsed key_unparsed year_unparsed meta_inconsistent key_stale tempo_stale artist_from_title no_sample_loaded seek_observed scrape_error:<field>`. `layout_changed` is added when all six fields are missing.

## Fixtures (synthetic; real saves are a user follow-up)
p1-full, p2-no-keytempo, p3-no-year, p4-unicode, p5-metadata-dialog-closed (the five), plus p6-layout-changed, p7-empty-no-player, p8-hostile. Each `pN.expected.json` is the exact `SampletteMeta`.

## Tests
- fixtures: exact JSON (U01–U05), ajv against `capture-meta.v1.json` samplette part (U06), purity/no clicks/no fetch (U07), idempotent (U08), version pin (U09), selector table (U10), duplicates in a "next up" list (U34), p6/p7/p8.
- parsers: tempo table (R04), all 24 keys + enharmonics + rejects (R05), years (R06), YouTube id forms (U11), page_url (U12), missing-one-at-a-time (U20–U29), placeholders (U31), split (U32), length/control chars (U35).
- fault injection: a throwing selector -> `scrape_error:<field>`, never throws (R07).
- watcher (fake timers): one event on load (T02), DOM churn -> 0 (T03), burst -> 1 (T04), A->B->C fast (T05), replay (T06), back (T07), same id new title (T08), null id hold (T12), leave (T20), stale title (R02), stale dialog (R03), seek observed (S02).
- integration: F3 `isTimelineMessage` accepts every message; `buildCaptureMeta` with watcher output validates against the schema; `normalizeTimeline` collapses block refreshes (I01, I02).
- static: no `.click(`, `dispatchEvent`, `fetch`, `XMLHttpRequest`, `window.open`, `location.assign`, `postMessage`, `submit(` in the F10 sources (N01).

## Bench
jsdom: lag from DOM swap to `send()` over 30 SPA swaps (p50/p95 vs the 250 ms guard), main-thread cost of `scrape()` on a 5k-node page, `wxt build` manifest check. Not measured: real Samplette markup, SW cold-start lag, Playwright E-series.

## Changes after review (2026-12-21, leader rulings)
- **B1**: a new title or artist under the same embed id is a new track. Its id is unknown, so the event has `youtube_id: null` and the block gets `META_INCOMPLETE`; A's id is never carried over. When the embed later shows a different id while the title stays the same, that id fills the block (the event stays frozen). These cases are counted in `observations.title_changes_same_id` (input to F21). Exceptions: a missing field appearing, and the R02 catch-up.
- **B2**: the id is read only from the iframe embed inside the player. Link fallbacks were removed. `SCRAPER_VERSION` is now 2.
- **B3**: no player means no track. Title, artist, year and id are read only inside a primary player match, or inside a fallback container that holds a YouTube embed. Leaving the player sends "left". Fixture p9 is a non-player page with headings and a YouTube link.
- **B4**: every message carries a seq (see the files above). Tests cover reordered retries.
- **S1/S2/S5**: text is capped by code point, and bidi controls and the BOM are stripped. A fallback dialog counts only if it has key/tempo fields or labels. `page_url` is capped at 2,048 characters.
- **S3**: the timing docs above were corrected. The cold-SW relay lag is a known gap against the 250 ms guard.
- **S4**: an orphaned script logs a console warning. The user-facing warning is an F3/F9 follow-up.
