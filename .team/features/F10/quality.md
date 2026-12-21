# F10 quality done-check: Samplette scraper + track timeline

Quality lead, 2026-12-21. Branch `team/f10-scraper` at ca7598d (code at e71d85c), PR #93 (draft, MERGEABLE/CLEAN vs main).

## Verdict: PASS (with conditions listed under Gaps)

## What I ran myself
- `cd extension && npx vitest run`: 18 files passed, 1 skipped (bench); 259 passed, 2 skipped. F10 files in `tests/unit/scrape/`: bench, fixtures, integration, missing, parse, send, watcher.
- `npx tsc --noEmit`: exit 0.
- `gh pr checks 93`: capture-e2e pass, extension pass, changes pass, ci-ok pass; contracts/device/plist-lint/service skipped (path filters, nothing changed there).
- `git merge-tree` vs origin/main: clean. vs origin/team/f9-uploader: one conflict in `extension/entrypoints/background.ts` (constants block), already noted by the reviewer. Whichever merges second resolves it and reruns the extension tests.
- Peer review: APPROVE at e71d85c (review.md, 4 blockers B1-B4 and S1-S5 fixed; S4 partly).

## SYNTHETIC fixtures (stated loudly)
Every page fixture (p1-p9) was hand-built on 2026-12-21; none was saved from samplette.io. The tests prove the scraper matches the developer's guess of the markup, not the real markup. The leader ruled this (wave2-rulings, F10). Test files and fixtures are marked SYNTHETIC; the fixtures README tells the user how to replace them. Consequence: the AC "5 saved pages -> exact expected JSON" is met on synthetic pages only. R2's Samplette-metadata part cannot be "verified" until the user supplies real saves and runs M01/M04.

## Acceptance criteria (spec F10)
| AC | Proof | Result |
|---|---|---|
| 5 pages -> exact expected JSON | `fixtures.test.ts` U01-U05, toStrictEqual vs `.expected.json`, plus ajv against `capture-meta.v1.json` (U06) | met, synthetic |
| Missing fields -> warnings, never throws | `missing.test.ts` (one-at-a-time, fault injection R07), p6/p7/p8/p9 | met |
| SPA next-sample -> one `track` event with the new id | `watcher.test.ts` T01 (and bench: 31 messages for 31 swaps) | met (jsdom; real SPA unverified) |
| Records whether Samplette seeks | S02, `seek_observed`, `observations` counters; bench s6 says "not determined", user step M04 | partly: recording exists, answer unknown by design (ruling) |
| No automation of Samplette (ToS 6) | static check N01 (no click/fetch/XHR/dispatchEvent/postMessage), purity U07 | met |

## R1 paths traced to tests (wrong or stale metadata must be loud or impossible)
| Path | Ruling | Test (passing) |
|---|---|---|
| New title or artist under the same id is a new track | leader ruling 1 | watcher T08/B1 (3 cases: title, artist, transient-empty not a change) |
| Id that cannot be checked -> null + META_INCOMPLETE | ruling 2 | watcher T08/B1, T12, T12b |
| Id comes only from the player iframe | ruling 3 | watcher B2, missing B2 (sidebar link never an id) |
| No player -> no track, and leaving sends "left" | ruling 4 | watcher p7, B3, T20, pagehide; fixtures p7, p9 |
| Monotonic seq; stale messages dropped; retry keeps seq | ruling 5 | send.test.ts (3 seq tests, reordered retry B->C->B-retry, context invalidated) |
| jsdom devDependency | ruling 6 | `package.json` adds jsdom, @types/jsdom only (dev); leader sign-off recorded in plan.md |
| Stale title / stale dialog carried to new track | R02, R03 | watcher R02 (2 tests), R03 (2 tests) |
| Parse errors give a plausible wrong value | R04-R06 | parse.test.ts: tempo 8 valid / 18 rejects, 24 keys round trip, year table |
| Scraper throws, no event, no warning | R07 | missing.test.ts fault injection -> `scrape_error:<field>` |
| Non-Samplette tab keeps a samplette block | R12 | watcher T20, pagehide |
| Hostile markup / bidi / lone surrogates / huge URL | S1, S5 | fixtures p8, parse/missing length tests |
| Output feeds F3 correctly | I01, I02 | integration.test.ts (`isTimelineMessage`, `buildCaptureMeta` schema, `normalizeTimeline`) |
F10 produces labels only and cannot raise a confidence level; its wrong-metadata paths all end in null + warning or a new boundary.

## Definition of done
| # | Item | Status |
|---|---|---|
| 1 | AC mapped to tests | yes (above) |
| 2 | Unit tests local + CI | yes; I re-ran, CI green |
| 3 | Bench recorded | yes, `bench.md` (lag p50 163 ms, p95 167 ms, 0.96 ms scrape on 5k nodes) |
| 4 | Peer review | APPROVE (ca7598d) |
| 5 | Assurance plan passed | test-plan.md exists; assurance.md not yet written. Runs in parallel, so not a block here; the leader needs it before merge |
| 6 | Docs | fixtures README exists; no install step changed |
| 7 | No open blocker/major; minors logged | no blockers or majors. Minors are NOT yet in `.team/followups.md` (see Gaps) |
| 8 | Traceability updated | R2 row updated by me; stays "tested" |

## Gaps (none blocking)
1. **Followups not logged.** `.team/followups.md` has no F10 entries. Leader should add: (a) user-facing warning for an orphaned content script (S4; needs F3/F9); (b) `seq` is wall-clock: reset per-tab last seq when `sender.documentId` changes (re-review minor); (c) `timelineChains` never cleared on tab close; (d) F7 should ignore Samplette metadata when REGION_SPANS_TRACKS (G4); (e) playback rate unreadable from the top frame (G5), F21; (f) real saved pages + M01/M04 by the user, then swap the synthetic fixtures; (g) SW cold-start relay lag not measured against the 250 ms guard; (h) Playwright E-series (E01-E04) not done.
2. **Untested handler.** The per-tab chain and stale-drop in `background.ts` (lines ~367-376) is covered only through `isNewer`; no test drives the handler itself. Minor; add when F9 merge forces a rerun of the background tests.
3. **`package.json`/lock** are F3-owned (+534 lock lines). The leader signed off; confirm at merge.
4. **F9 merge conflict** in `background.ts` (trivial, described in review.md).
5. **Seek answer for F21 is unknown.** The ruling accepted this; F21 stays deferred until the user runs M04.

## Result
**PASS.** Condition for merge: leader logs the follow-ups above, and assurance.md shows pass.
