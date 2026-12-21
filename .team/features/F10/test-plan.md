# F10 test plan: Samplette scraper + track timeline

Written by assurance from the spec (§3.2 `capture-meta` `samplette` and `timeline`, §6 F10, §7 F21 note, charter ToS decision, Wave 1 F3 clarifications), `contracts/schemas/capture-meta.v1.json`, `extension/lib/meta.ts` (`TimelineMessage`, `isTimelineMessage`, `normalizeTimeline`) and the F3 review items handed to F10 (item 8), before F10 code. 2026-12-21.

**Scope rule (user-approved).** Samplette pages are scraped read-only, by the user's own browser, one capture at a time. All tests use **saved page fixtures only**. No test, script or CI job contacts samplette.io. No automation of Samplette (no clicking next, no loops, no harvesting; ToS §6 decision in the charter). Fixtures are saved by the user by hand ("Save page as") and committed under `extension/tests/fixtures/pages/`. Assurance never fetches them.

Legend. Auto: **V** vitest + jsdom on fixtures; **E** Playwright against a local static server that serves the fixtures and a fake player (no network); **M** manual by the user on the real site. Priority: **P0** R1 / wrong metadata that could raise a result; **P1** spec acceptance; **P2** polish.

## Acceptance mapped to cases

| AC (§6 F10) | Cases |
|---|---|
| 5 saved pages -> exact expected JSON | F10-U01..U10 |
| Missing fields -> `warnings`, never throws | F10-U20..U39, F10-R* |
| SPA next-sample emits one `track` event with the new id | F10-T01..T14, F10-E01..E04 |
| Records whether Samplette seeks within videos (input to F21) | F10-S01..S06 |
| No automation of Samplette (ToS §6) | F10-N01..N06 |
| F3 follow-up: stale Samplette block after leaving | F10-T20..T23 |

## R1 silent-failure paths (first)

Scraped metadata feeds fusion: Samplette key/tempo can lower a result but never alone raise it to green. Wrong metadata is wrong in the quiet direction (it makes an analysis "agree" or disagree). Each of these must be loud or impossible.

| ID | Silent path | Test | Expected | Auto | Pri |
|---|---|---|---|---|---|
| F10-R01 | Page markup changes; scraper returns all nulls and no warning, so the capture goes out looking like "Samplette had nothing" | Fixture with every selector missing (renamed classes) | `warnings` lists every missing field (`no_title`, `no_artist`, `no_year`, `no_youtube_id`, `no_key`, `no_tempo`) AND a distinct `layout_changed` (or `selectors_unmatched`) warning when ALL fail. Warnings reach the service (`samplette.warnings`) and the popup shows "Samplette page not recognised". Never silent | V | P0 |
| F10-R02 | Stale metadata from the PREVIOUS sample attached to the next capture (SPA race: DOM not yet updated when the track event fires) | Fixture sequence: event fires, title still old for 300 ms, then updates | Event carries the NEW id only with the new title/artist, or is held until DOM and YouTube id agree. A mismatch between `youtube_id` and the visible title -> warning `meta_inconsistent` and key/tempo dropped. Never old title + new id | V | P0 |
| F10-R03 | Key/tempo belong to the previous track (metadata dialog opened for track A, user moves to B, dialog DOM remains) | Fixture: dialog node retained from prior track | key/tempo null with `key_stale`/`tempo_stale` warning, or re-read after change. Wrong tempo never attached | V | P0 |
| F10-R04 | Parse errors yield a plausible wrong value: `"85 BPM"` -> 85 fine, `"8.5"`, `"170-175"`, `"85,5"`, `"~85"`, `"0"`, `"-5"`, `"N/A"`, `"—"`, `"1e3"`, `"850"`, localized decimal comma | Table of strings | Valid -> number > 0 and in a sane range (e.g. 20..400, G3); everything else -> null + `tempo_unparsed` warning. Never `NaN`, `0`, negative, or a half-parse (`"170-175"` -> 170 is WRONG: null+warn) | V | P0 |
| F10-R05 | Key parse: `"D minor"`, `"Dm"`, `"D♯ min"`, `"Eb major"`, `"D# Minor"`, `"Open key 7m"`, `"Camelot 8A"`, lowercase, extra spaces, `"Unknown"`, empty | Table | Output is exactly a member of `common.v1.json#/$defs/key_name` (validated with ajv) or null + `key_unparsed`. Enharmonic spelling normalised to the project names (C Db D Eb E F F# G Ab A Bb B). A wrong enharmonic or relative key is a silent wrong key: test each of 24 keys round trip | V | P0 |
| F10-R06 | Year parse wrong (`"1972-1974"`, `"c. 1972"`, `"72"`, `"19720"`) | table | integer 1000..current+1 or null + `year_unparsed` | V | P1 |
| F10-R07 | Scraper throws (null deref) inside the content script: no timeline event, capture goes out with an empty timeline and no warning | Fixture with malformed DOM, text nodes, shadow DOM, `<template>`, detached nodes; inject faults into each selector function | Every extractor is individually guarded; a throw becomes a warning `scrape_error:<field>` and a log line, not a crash; the observer keeps running; extension still sends a track event with what it has. Global `try/catch` around the MutationObserver callback | V | P0 |
| F10-R08 | Content script not injected (manifest match pattern wrong, www vs bare host, `/*` vs path, SPA route not matched, iframe) so capture works but no metadata ever, silently | E: serve fixtures at the real host patterns using `--host-resolver-rules` or a local `*.localhost` mapping | Manifest `content_scripts.matches` covers `https://samplette.io/*` and `https://www.samplette.io/*` (confirm host in G1); `run_at`; `all_frames` decision. On a Samplette URL with NO scraper message within N s of arming, popup shows "no Samplette metadata" (not silence) | E+V | P0 |
| F10-R09 | Timeline event lost because the SW is asleep when the content script sends | Send with SW stopped | `chrome.runtime.sendMessage` wakes the SW; failure (`Receiving end does not exist`, extension reloaded: "context invalidated") is caught, retried once, logged; content script after extension reload stops cleanly, and the user sees a warning on next capture (orphaned script) | V | P0 |
| F10-R10 | Event posted for an unarmed tab vs armed tab confusion: lastTrack is stored in session storage and replayed at arm | arm after 3 track changes | Arm replays only the latest track of THAT tab; a track from another tab never leaks | V | P0 |
| F10-R11 | Duplicate or missing track events across SPA navigations make F7 split a single track in two (or merge two) | See T-series | One event per real change; none for non-changes | V | P0 |
| F10-R12 | Non-Samplette tab keeps a Samplette block after navigating away (F3 review 8: `samplette` set once, never cleared) | Navigate Samplette -> other site (full load and SPA route out) | Content script sends `samplette: null` (or the offscreen clears on tab URL change); capture on the other site has NO `samplette` | V+E | P0 |
| F10-R13 | Metadata captured at the wrong moment: user marks IN on track A and OUT on track B; which `samplette` block is attached? | Timeline A->B, mark spans both | Per-track samplette data must come with each timeline entry, or the capture carries the track at region start with a `region_spans_tracks` flag derived from timeline. Today `samplette` is one block (latest). Wrong-track tempo can make a spanning clip look "agreeing". See G4 | V | P0 |
| F10-R14 | Playback rate or seek not recorded, so a time-stretched or jumped region looks like a clean one | Fixture player with `playbackRate=1.25`, seek during play | At minimum recorded (S-series). `capture_health.playback_rate` is filled by someone (F3 X5 open): see G5 | V | P0 |

## Unit cases: fixtures and extraction

Fixtures (5 required by spec; assurance proposes the coverage matrix so the five are not five copies of the happy path):

| Fixture | Content | Purpose |
|---|---|---|
| `p1-full.html` | title, artist, year, youtube id, key + tempo in the Metadata dialog | happy path |
| `p2-no-keytempo.html` | Metadata dialog empty ("no data") | null key/tempo, warnings `no_key`,`no_tempo` |
| `p3-no-year.html` | year absent or `Unknown` | year null |
| `p4-unicode.html` | non-ASCII title/artist (`Sigur Rós`, `Beyoncé`, CJK, emoji, RTL), `&amp;` entities, very long title, leading/trailing whitespace, `&nbsp;` | text normalisation |
| `p5-metadata-dialog-closed.html` | dialog not open (key/tempo live behind a click) | see G2: scraper must not click the dialog (no automation). Expected: null + `key_tempo_not_loaded` warning |
| `p6-layout-changed.html` (assurance addition, not one of the five) | renamed classes | R01 |
| `p7-empty-no-player.html` | page with no sample loaded (landing/login) | no track event, no throw |
| `p8-hostile.html` | HTML in the title, `<script>` text, 10 MB text node | no injection, bounded sizes |

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F10-U01..U05 | Each of the 5 spec fixtures -> exact expected JSON (`deepEqual`), including `scraper_version`, `page_url` (no query tokens, see U12), `warnings: []` where complete | V | P1 |
| F10-U06 | Expected JSON validates against `capture-meta.v1.json` `samplette` subschema (ajv) for every fixture | V | P0 |
| F10-U07 | `scrape()` is pure: given a `Document` (jsdom) returns a result with no DOM mutation, no clicks, no network (spy on `fetch`, `XMLHttpRequest`, `click`, `dispatchEvent`) | V | P0 |
| F10-U08 | Idempotent: scraping twice gives equal output | V | P1 |
| F10-U09 | `scraper_version` is an integer >= 1 and bumps are tied to selector changes (test pins the constant so a change forces a conscious edit) | V | P2 |
| F10-U10 | `selectors.ts` has one place for all selectors, each with a primary and a fallback; the test lists them (so a page change is a one-file fix) | V | P2 |
| F10-U11 | YouTube id extraction: from iframe `src` (`/embed/<id>`), `youtube.com/watch?v=`, `youtu.be/`, `?list=` extras, `nocookie` host, ids with `-` and `_`, 11-char check | V | P0 |
| F10-U12 | `page_url` strips query/hash tokens that could be private (session ids); keeps origin + path. Confirm what the service needs (G6) | V | P1 |
| F10-U20..U29 | One missing field at a time (title, artist, year, id, key, tempo) -> that field null, exactly one matching warning, others intact | V | P0 |
| F10-U30 | All missing -> every warning + `layout_changed`; still returns a valid object | V | P0 |
| F10-U31 | Whitespace-only / `"N/A"` / `"Unknown"` / `"-"` strings are treated as missing, not as a title "Unknown" (F7 would then display/compare it) | V | P1 |
| F10-U32 | Title with the artist embedded (`Artist - Title` in one node) split rule documented (G7) | V | P1 |
| F10-U33 | Multiple artists / "feat." / commas: kept verbatim | V | P2 |
| F10-U34 | Duplicate elements matching a selector (related-samples list also has titles): picks the player's current one, not the first in the DOM. Fixture has a "next up" list | V | P0 |
| F10-U35 | Max lengths (title 500 chars) and control-character stripping | V | P2 |
| F10-U36 | Shadow DOM / iframe: documented unsupported -> warning, not crash | V | P2 |
| F10-U37 | Locale of the page (other language labels like "Tempo"/"Key"): label matching tested or limited (G8) | V | P2 |

## Track timeline (T-series)

The content script emits `{type:'timeline', event:{kind:'track', youtube_id, title, artist}, samplette}`; `isTimelineMessage` accepts only `kind==='track'`.

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F10-T01 | Fixture + simulated SPA next-sample (swap DOM nodes, `history.pushState`, YouTube iframe `src` change) | Exactly ONE event with the new `youtube_id`; none for the old | V | P0 |
| F10-T02 | Initial page load on a loaded sample | One event at load (so the buffer start has an entry); not two (initial scrape + observer) | V | P0 |
| F10-T03 | DOM churn without a track change (progress bar ticks, comments, hover, ads, style changes, title blink) | Zero events (debounced, compared to last emitted id) | V | P0 |
| F10-T04 | Burst: 5 mutations in 50 ms for one change | One event after debounce; debounce window documented and < the F7 guard (250 ms, ruling A3) | V | P0 |
| F10-T05 | Rapid double next-click (A->B->C within 300 ms) | Events for the ids that actually became current; final state C. Intermediate B emitted or not is documented (G9); no lost C | V | P1 |
| F10-T06 | Same track replayed (same id, user presses replay/loop) | No new event (id unchanged), or a documented event; never a flood | V | P1 |
| F10-T07 | Previous button back to an earlier id | New event (id differs from last) | V | P1 |
| F10-T08 | Same video id, different title (data refresh) | Update samplette block, no new track event (or one, documented) | V | P2 |
| F10-T09 | Event ordering vs frame stamping: message sent at time t reaches offscreen after SW wake (up to ~hundreds of ms); stamping uses receive time | Document the lag budget; E-test bounds the lag (< 250 ms on a warm SW) since F7 uses +/- 250 ms around track changes. Cold SW lag measured and reported (bench) | E | P0 |
| F10-T10 | Event while the tab is not armed | Stored for replay at arm (F3 `track:<tabId>`), not lost | V | P0 |
| F10-T11 | Event for a tab that is not the armed tab | Not forwarded to the offscreen ring; stored per tab | V | P0 |
| F10-T12 | `youtube_id` null on a track event (id not yet in DOM) | Wait for id; if it never arrives emit with `youtube_id:null` and warning; never emit an event keyed on a stale id | V | P0 |
| F10-T13 | Observer lifecycle: disconnects on `pagehide`, no duplicate observers if the script is injected twice (extension reload, bfcache restore) | exactly one event per change | V | P0 |
| F10-T14 | MutationObserver cost: throttled, `characterData`/`subtree` scope narrow; 10k mutations/s does not block the page > 50 ms | V | P2 |
| F10-T20 | Leaving Samplette within the SPA (route to a non-player page) | Event/message that clears the block (`samplette: null`), or the offscreen drops the block (R12) | V | P0 |
| F10-T21 | Full navigation away, back button, tab reload while armed | Armed capture continues; after reload a new initial event is emitted | E | P1 |
| F10-T22 | Capture on a non-Samplette tab after a Samplette session in the same tab: no `samplette`, `timeline` has no stale track (or entries marked before) | E | P0 |
| F10-T23 | Two Samplette tabs, one armed: events from the unarmed tab never reach the ring | E | P0 |
| F10-E01 | Playwright with local fixture server: simulate next-sample 3 times with a 440 Hz source (F3 SPA test fixture reused); capture spanning tracks | `meta.timeline` has the right ids at frames within +/- 250 ms of the page-change instants; samplette block present | E | P0 |
| F10-E02 | Manifest/build: `wxt build` output contains the content script with the expected `matches` and no `<all_urls>`; host_permissions still `http://127.0.0.1/*` only plus the Samplette origin if required (F3-U106) | S | P1 |
| F10-E03 | Contract: message accepted by `isTimelineMessage` and by the F3 handler (`background.ts` generic handler) end to end | E | P0 |
| F10-E04 | Content script isolated-world: does not read or set page JS variables; page cannot spoof timeline messages (messages only from the extension context; `sender.tab` checked, `sender.id`) | V | P1 |

## Seek / pause / rate recording (input to F21)

Spec: "records whether Samplette seeks within videos". Not an event kind in v1 (reserved).

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F10-S01 | Define the observation: how it is recorded (log file? `docs/` note? a `warnings` entry? a field in the scraper result). Test asserts the artefact exists and is machine readable (G10) | V | P1 |
| F10-S02 | Fixture/fake player that seeks forward 10 s inside the same video id | Recorded as `seek` observation; NO timeline `track` event | V | P1 |
| F10-S03 | Pause and play | Recorded; no track event | V | P2 |
| F10-S04 | `playbackRate` 1.25 | Recorded; feeds `capture_health.playback_rate` or a warning (R14) | V | P0 |
| F10-S05 | A seek while armed and inside the buffer region: capture is not silently clean. If F21 is deferred, at minimum a warning `SEEK_IN_REGION` reaches the service so it can cap at yellow. Gap: spec says F21 deferred "phase-jump splitting plus drift rules keep the worst case at yellow or red", relies on F4 signals; confirm. | V | P0 |
| F10-S06 | Manual on the real site (M01): whether Samplette seeks within a video during normal use; result written to `.team/features/F10/bench.md` with the date, a yes/no, and how observed (user's own session, one sample at a time) | M | P1 |

## ToS / no-automation (N-series)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F10-N01 | Static scan of `scrape.ts`, `samplette.content.ts`: no `.click()`, `dispatchEvent`, `fetch`, `XMLHttpRequest`, `window.open`, `location.assign`, `setInterval` that navigates, form submits, `postMessage` to the page | V (grep/AST test) | P0 |
| F10-N02 | Content script performs no network requests (Playwright request log on the fixture server records none from the script) | E | P0 |
| F10-N03 | No code path advances the sample; no timer re-scrapes more than once per mutation burst (rate limit) | V | P1 |
| F10-N04 | No repo test or script contains a samplette.io URL used for fetching; fixtures only; CI has no network step to the site (`grep -r samplette.io` allowed only in `matches`, comments, `page_url` examples) | S | P0 |
| F10-N05 | Fixtures carry no user data: strip cookies, auth tokens, emails, session ids, analytics ids from saved pages; fixture review checklist | S | P1 |
| F10-N06 | Fixture licensing: committed pages are the user's own saves for test only; large third-party scripts/images stripped | S | P2 |

## Integration (neighbours)

| ID | Case | Neighbours | Expected | Auto | Pri |
|---|---|---|---|---|---|
| F10-I01 | F3 `buildCaptureMeta` with F10 output: meta validates against `capture-meta.v1.json` (timeline + samplette) | F3,F0 | pass for the 5 fixtures | V | P0 |
| F10-I02 | F3 `normalizeTimeline` over F10-produced events including the latest-before-buffer-start entry | F3 | correct entries | V | P0 |
| F10-I03 | F6 accepts the uploaded meta (TestClient) incl. warnings array and `samplette.key` as a name | F6 | 202 | S | P0 |
| F10-I04 | F7 `TIMELINE_MISSING`: non-Samplette tab -> one-entry/empty timeline gives the level §4.1 says (ruling A5). Verify F10 does not fabricate a track on non-Samplette pages | F7 | no fabricated entries | V | P0 |
| F10-I05 | F5 fusion consumes `samplette.key/tempo`: scraped `85` vs analysis `170` -> octave yellow; scraped wrong key never yields green alone. Cross-check with real scraper output strings (e.g. `"D minor"`), not hand-made JSON | F5 | pipeline test in F12 time | S | P1 |
| F10-I06 | F9 popup shows `samplette.warnings` | F9 | visible | V | P1 |
| F10-I07 | F3's armed-tab replay (`lastTrack`) and F10's initial event do not double-emit (T02 + arm) | F3 | single timeline entry | V | P1 |

## Bench requirements (`.team/features/F10/bench.md`)

1. Fixture table: file, saved date, how it was saved (by the user, no tool), size, fields present, expected JSON; state that no live scraping ran in the test suite.
2. Coverage: selector hit table (primary/fallback used per fixture).
3. Event-lag measurement: time from DOM change to offscreen stamp (warm and cold SW), p50/p95 over >= 30 simulated changes; compared with the 250 ms guard.
4. Observer overhead (ms of main-thread time per mutation burst on fixture with 5k nodes).
5. Seek/pause/rate observation result from the user's real use (S06), or "not measured" stated.
6. Parse tables outcome (R04, R05): count of inputs per class and the exact outputs.
7. What was NOT measured: layout drift over time, live page markup other than saved pages, logged-in vs anonymous views, mobile layout.

## Manual (user's Mac, real site, by the user)

| ID | Steps | Expected |
|---|---|---|
| F10-M01 | Use Samplette normally for 10 samples; capture 3, one across a next-sample click | Popup/log show title, artist, key/tempo when the Metadata dialog has them; timeline in the uploaded capture matches what was heard |
| F10-M02 | Open and close the Metadata dialog | key/tempo appear only when loaded; never attached from the previous track |
| F10-M03 | Capture after navigating to a non-Samplette site in the same tab | No Samplette block |
| F10-M04 | Check seek behaviour once (S06) | recorded in bench.md |

## Ambiguities and spec gaps for the leader

- **G1.** Exact Samplette host(s) for `content_scripts.matches` and whether `host_permissions` must list it (a content script match does not need a host permission, but fetches would). Does the site use `www`? Spec never names the origin. F3-U106 mentions "the Samplette origin".
- **G2.** The key/tempo live in a "Metadata dialog" (design doc). Scraping them requires the dialog to be open or its DOM present. The scraper may not click (no automation). Confirm: key/tempo are scraped only when already present, otherwise null with a warning. If the DOM is lazy, key/tempo will be null most of the time, making the metadata cap rarely active (R1 impact: more yellow, fine).
- **G3.** Sane ranges for tempo (20..400?) and year; behaviour for out-of-range values.
- **G4.** Per-track metadata: `capture-meta.samplette` is one block, but a region can span tracks. Does the timeline entry carry key/tempo per track (schema allows only `youtube_id,title,artist`)? Today wrong-track tempo can be fused. Assurance recommends: samplette block = the track at region start; flag `region_spans_tracks` already exists in `signals.health`; F7 must use it to ignore metadata when spanning.
- **G5.** Who fills `capture_health.playback_rate` (open since F3 X5): F10 (reads `video.playbackRate` from the YouTube iframe, which is cross-origin and not readable from a content script on the parent page) or nobody? If nobody, `PLAYBACK_RATE` red can never fire. Probably undetectable from the page; then S04 can only record Samplette's own UI speed control if one exists.
- **G6.** Is `page_url` needed by the service, and may it include query/hash (private)? Recommend origin + path only.
- **G7.** Rule for splitting `Artist - Title` when one node holds both; and which of title/artist is authoritative.
- **G8.** Page language/labels: English only?
- **G9.** Intermediate tracks in rapid skipping: emit all, or only those that played > X ms?
- **G10.** Where the F21 input ("seeks within videos?") is recorded and in what form; plus whether the answer is a code observation (the scraper logs it) or a human note in bench.md.
- **G11.** `isTimelineMessage` accepts only `track`. The F3 comment says any v1 kind (review minor 11). F10 must not send seek/pause/play/rate until F21; confirm.
- **G12.** `samplette: null` on leaving vs omitted: the schema allows null/absent; F3 plan says omitted on non-Samplette tabs. F3 `timeline()` only sets `samplette` when the message has it. Agree on a clear message (needs an F3-side change in `offscreen/main.ts:187`, a file F10 does not own). Who edits it?
- **G13.** Sub-frames: Samplette's YouTube player is an iframe; the content script on the top frame cannot read it. Is `all_frames` needed? A frame script gets the player events but the DOM metadata is in the parent: two scripts must coordinate. Spec silent.
- **G14.** Fixture provenance: the user must save the 5 pages. Until then F10 tests cannot be written against real markup; developer may need synthetic fixtures first, which only prove the scraper agrees with the developer's guess (R1: label as such in bench.md). Flag to the leader: the real fixtures are a dependency on the user.
