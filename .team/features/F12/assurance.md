# F12 assurance (integration test)

Tester: assurance. Date 2026-12-22. Code: `team/f12-pipeline` (code identical to 2331c68; 2be0f72 adds only `quality.md`).
Real service (`crate-capture serve`, real child, real models), temp HOME, port 47893 (47823 untouched). Synthetic
WAVs only; no audio played. Main is ahead (F17, F3b, charter pivot); a trial merge of `origin/main` is clean
(no conflicts) but the merged tree was not re-run.

**Verdict: SHIP WITH FOLLOW-UPS**

## Results

| # | Case | Result | Evidence |
|---|---|---|---|
| 1 | 19 clips via `/v1/analyze`: 6 music (known BPM+key), 4 clicks, 2 tones, 2 silence, 2 noise, 3 short | pass | Greens: click 110/128/150 BPM exact; music_120 C major BPM+key green; no wrong green. Octave cases (music_174 -> 86.9, music_90 -> 180) are yellow with `EST_OCTAVE`. |
| 1b | Silence / noise / too-short are red with codes | pass | silence_30s, short_0.3/1/3s: red `TOO_SHORT`, `NO_BEATS`, `WARP_UNAVAILABLE`, `KEY_FAILED`, `SILENT_INPUT` (silence_dither also). noise_white/pink: red, key `EST_DISAGREE`, `LOW_VOTE`. |
| 1c | 30 captures via `/v1/captures` (60 s, 10 clip types x3) | pass | Key green all correct for music; noise_white red; one event per capture. |
| 2 | `META_INCOMPLETE` when both names unreliable | pass | No timeline names + no/unconfirmed Samplette: yellow, system `TIMELINE_MISSING`, `META_INCOMPLETE`, name "Capture 04:00". Timeline named, or yt id matches: no code. |
| 3 | Cache eviction (`CRATE_ANALYZE_CACHE_MAX_ENTRIES=5`) | pass | 5 files after 19+ analyses; after restart the 5 newest hit disk (0.0 s), older recomputed (1.0-1.4 s); failures not cached. |
| 4 | SIGKILL mid-analysis (3 queued captures), restart | pass | States analyzing/received/received; after restart all three `delivering`, attempts 2/1/1, exactly one event each, no orphan children. |
| 5 | Latency / memory (30 captures, 60 s) | pass | p50 1.82 s, p95 1.83 s, max 1.90 s (target < 15 s). Parent peak 80 MB, child peak 1115 MB (< 2 GB). Bench.md: p95 4.5-4.8 s on 2-min GiantSteps. |
| 6 | Existing suite `CRATE_CI=1 pytest -m "not slow and not mac"` | pass | 1621 passed, 35 deselected, 201 s. |

## Concerns

None blocker, none major.

- **Minor** (F12 owner): beatless tones (A440, C4) get a yellow BPM (112, 97) with `FEW_BEATS`, `MODEL_FALLBACK`; a number is shown for a clip with no beats. Never green. Consider red for FEW_BEATS+MODEL_FALLBACK.
- **Minor** (F12/F5): 1 s and 0.3 s non-silent clips carry `SILENT_INPUT` ("under 1 s non-silent audio"); the code reads oddly beside `TOO_SHORT`. Wording only.
- **Minor** (F12): bare click tracks give key "A minor" yellow (`LOW_MARGIN`) from a 220 Hz bed; honest yellow but there is no key in a click.
- **Minor** (process): the 15 s synthetic `/analyze` set is not a wrong-green gate for real music; key wrong-green 3/34 on GiantSteps (bench.md) stands and is a model limit (key parked by the charter pivot).
- **Minor** (leader): `serve` fires real macOS notifications (osascript, no sound) for every yellow/red capture; temp-HOME tests still notify the desktop.
- **Not run**: T92 (Live playing, no dropouts), T93 (ingest during a job), slow real-model suite, merged-with-main re-run.
