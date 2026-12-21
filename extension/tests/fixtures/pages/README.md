# Samplette page fixtures (F10)

**All fixtures here are SYNTHETIC.** They were hand-built on 2026-12-21 to resemble a Samplette sample page,
without access to samplette.io (leader ruling: the agent builds fixtures; real saves are a user follow-up).
They prove the scraper agrees with the developer's guess of the markup, not with the live site.

| File | Purpose |
|---|---|
| p1-full.html | happy path: title, artist, year, YouTube id, Metadata dialog with key + tempo |
| p2-no-keytempo.html | dialog open but "No data" -> `no_key`, `no_tempo` |
| p3-no-year.html | year "Unknown", nocookie embed, `F# Minor`, `102.5` |
| p4-unicode.html | NFC/NBSP/entities/CJK/emoji/RTL, `E♭ major`, `96 bpm` |
| p5-metadata-dialog-closed.html | dialog not open (never clicked) -> `key_tempo_not_loaded` |
| p6-layout-changed.html | renamed classes -> every field warned + `layout_changed` |
| p7-empty-no-player.html | landing page, no player -> no track event |
| p8-hostile.html | markup in text, control chars, `170-175` tempo -> `tempo_unparsed` |

`pN.expected.json` is the exact `samplette` block for `https://samplette.io/` (query and hash dropped).

## Replacing them with real pages (user follow-up)
1. On samplette.io, with a sample playing, Chrome > Save page as > "Webpage, HTML only".
2. Remove account data before committing: your name/avatar/email, `<script>` tags, cookies/tokens in inline JSON.
3. Save as `rN-<what>.html`, write `rN-<what>.expected.json` by hand from what the page shows, fix
   `lib/selectors.ts` until `npx vitest run tests/unit/scrape` passes, and bump `SCRAPER_VERSION`.

| p9-non-player-heading.html | (review B3/B2) search page with h1/h2 and a YouTube link, no player -> no track, no id |
