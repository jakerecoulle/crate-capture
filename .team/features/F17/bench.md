# F17 bench

Date 2026-12-21, MacBook (darwin), branch `team/f17-reviews`. Headless Chromium via Playwright 1.66 (the
extension's `node_modules`). Service: real uvicorn on a free port, tmp HOME, 10 synthetic analysed clips
(12 s click tracks at the true tempo + a tonic drone; results from the production scorer with the pinned
stamp). Nothing touched the user's library or Ableton folders.

```bash
PLAYWRIGHT_NODE_MODULES=<repo>/extension/node_modules node scripts/bench/label_bench.mjs
```

## Labelling 10 clips through the page (mouse only, every click counted)

| # | Clip | Level | Answer | Actions |
|---|---|---|---|---|
| 1 | Octave case A (shown 85.7, true 171.4) | yellow | Play, x2, key correct, downbeat OK, Save | 5 |
| 2 | Octave band but right (88) | yellow | correct, correct, OK, Save (loop keeps playing) | 4 |
| 3 | Octave case B (90 -> 180) | yellow | x2, correct, OK, Save (fails), Save | 5 (incl. retry) |
| 4 | Slow one (78) | yellow | 4 | 4 |
| 5 | Relative key (A major -> F# minor) | yellow | correct, Relative, OK, Save | 4 |
| 6-8 | 3 audits (one wrong key: G minor -> Bb major) | green | 4 each | 4 |
| 9 | XSS title `<img src=x onerror=alert(1)>` | green | 4 | 4 |
| 10 | Unlabelled green | green | 4 | 4 |

- **Actions per clip: 5, 4, 5, 4, 4, 4, 4, 4, 4, 4** (T72 proxy: <= 6; PASS). The first clip needs Play
  (autoplay policy); after that the next clip starts looping as soon as the previous one is saved.
- Page mechanics for all 10 (bot speed, no listening): **2.1 s** total, ~166 ms per clip including the
  POST, the next queue item and decoding its WAV.
- Modelled human time: one 12 s loop of listening + 4-5 clicks at ~1.5 s ≈ 19 s per clip ≈ **3.2 min for
  10 clips** (< 5 min target). This is a model, not a measurement: the real timed run with ears is
  local-only with the user (test plan T72); tune the page, not the target, if it is slower.

## Browser checks in the same run

| Check | Result |
|---|---|
| T07 Enter / Space on a focused Save posts nothing | PASS |
| T69 network failure on save: item stays, retry reuses the same `review_id` | PASS |
| T46 zero requests to hosts other than 127.0.0.1 | PASS (0) |
| T47 third-party title rendered as text, no dialog | PASS |
| Queue empty, `needs_review` 0/0, `/status.audit` = {n: 3, wrong_green: 1}, 10 review rows | PASS |
| T43 page on another local origin: no-cors `text/plain` POST and CORS JSON POST write nothing | PASS |
| T41 that page cannot read `/v1/label/queue` or play `audio/clip` (Sec-Fetch-Site block) | PASS |
| T45 that page's `<iframe src=/label>` is blocked (`chrome-error://`) | PASS |
| `crate-golden export` of the run into a tmp corpus: 10 gold rows, 10 snapshots, 0 stale | PASS |

Bug found by the bench and fixed: audits answered on the page were posted as `label_page`, so
`/status.audit.n` stayed 0. The page now posts `source=audit` for audit items.

## pytest
`make test` after merging main: 1505 passed; F17 adds 182 tests in `service/tests/unit/reviews`, including the node run of
`core_test.mjs`). `crate-golden eval` on exported tmp corpora never exits 2 (T10, T85, T87).
