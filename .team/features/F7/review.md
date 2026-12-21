# F7 review (R1, peer): segmentation + clip cut

Reviewer: peer developer. Branch `team/f7-segment` at 3ea6896. 2026-12-21.

**Verdict: CHANGES REQUESTED** (0 blocker, 2 major, 4 minor). The cut itself is exact and the timeline handling is solid;
the two majors are doubts the code has in hand and drops.

## What I ran
- `uv run pytest -q tests/unit/segment`: 136 passed (2.7 s). Every F7 test-plan id is referenced in the tests.
- 10 adversarial tests of my own (kept out of the branch; source at the end of this file), run inside `tests/unit/segment`.

## Cases checked (R1 focus)

| Case | Result |
|---|---|
| Off-by-one frame | OK. Sentinel ramp cut [1234, 5678): first = 1234, last = 5677, frames = 4444. `[in, out)` used everywhere. |
| Ring wrap | OK. Absolute frames rebased by `buffer_start_frame`; matches F3 `normalizeTimeline` (keeps the latest event ≤ bufferStart, drops ≥ bufferEnd). |
| `buffer_start_frame` missing | OK per A2. With a wrapped ring and frames that still fit, the boundary lands 20 s off, but `META_INCOMPLETE` + (here) `REGION_SPANS_TRACKS` red fire. Frames past the end discard the timeline (yellow). |
| Sample-rate mismatch | Raises `SegmentError`, but only after `clip.wav` is written (minor m1). |
| Stereo, one silent channel | OK. `ClipInfo.peak` is over every channel; mono −6 dB is known, and it errs towards more alerts. |
| Timeline jitter | OK. A→B→A→B flicker inside 100 ms gives three boundaries, run = B, region beside it flagged near. Scraper latency beyond ±250 ms is outside F7 (minor m3). |
| Silence straddle | `REGION_HAS_GAP` fires only when the gap is strictly inside the region. A region that **starts or ends** in a long silence raises nothing (major M1). |
| Clamped start | OK. `REGION_CLAMPED` yellow. |
| Missing timeline | OK. Empty, null-identity and reserved-kind-only all give `TIMELINE_MISSING`. |
| Two-song buffer | With a timeline: T8/T9 correct. A Samplette one-entry timeline on a two-song buffer (change not scraped) gives `()`, no doubt at all (minor m4). |
| Peak cross-check | Only a zero/non-zero disagreement is noted. A large disagreement is a free misalignment detector and is dropped (major M2). |

## Major

**M1. A region that is mostly silence can come out with no reason at all.** `segment.py:328`, `segment.py:332-343`, `segment.py:350`.
Buffer: song A 0–60 s, silence 60–100 s, song B 100–180 s, timeline `[A@0]`. Region 59.9–90 s (0.1 s music, 29.9 s silence):
`reasons == ()`, run = [0, 60), `active_s = 60`. Region 70–100.2 s (30 s silence, 0.2 s of B): also `()`, segment = song B.
The silence ends at or past `b` (or starts before `a`), so `a < s and e < b` fails; `active_s` is measured on the segment (the
neighbouring run), never on the region. Live receives a 30 s clip that is 99% silence, warped from a song it barely contains,
and nothing stops it from going green. That is a cut whose content does not match what was analysed, with the doubt in hand.
Fix (either, both R1-safe): compute `region_active_s` with `io.active_seconds(mono[a:b])` and raise `SILENT_INPUT` when it is
< 1 s; and raise `REGION_HAS_GAP` (or a new yellow) when any silence run of ≥ `silence_min_s` overlaps the region, not only when
it is strictly inside. Add both cases as tests.

**M2. `PEAK_MISMATCH` ignores every disagreement except zero vs non-zero.** `segment.py:361`.
Meta peak 0.71, samples peak 0.10 over the same region: no note, no log. Ruling A6 says "if it differs from the meta peak, add a
note". F3 computes the peak over the float region it marked (`offscreen/main.ts:215`); the s24 encode moves it by at most
~1.2e-7. So a difference above, say, 1e-4 means the service is not looking at the frames F3 marked (region in the wrong frame
space, a truncated or re-encoded buffer). That is the one end-to-end check that the cut is aligned, and it is cheap.
Fix: note `PEAK_MISMATCH` and log ERROR when `abs(pk - meta_pk) > 1e-4` (or a relative tolerance). I would also raise a yellow
(`META_INCOMPLETE` or a new code) since the alignment is in doubt; at least the note per A6. Test with 0.71 vs 0.10.

## Minor

**m1. `prepare()` cuts before it validates.** `segment.py:429-434`. With `audio.sample_rate`, `frames` or `channels` wrong in
the meta, `cut_clip` has already renamed `clip.wav` into place when `SegmentError` is raised (tested: the file exists). If F12's
failure path inserts the red "?" track from that file, a clip cut in a frame space the service has just rejected reaches Live.
Move the `sf.info` checks (rate, frames, channels vs meta) ahead of the cut, or delete the clip on error.

**m2. Silence detection is grid-bound.** `segment.py:226-237`. A gap of 1.50–1.55 s not aligned to the 50 ms grid can count as
29 frames and not split. Documented in bench.md; fine for v1, but the `REGION_HAS_GAP` fix in M1 should use the same runs, so
note it in docs/confidence.md when the rows go in.

**m3. Timeline latency is not modelled.** `segment.py:317-325`. A track entry stamped 1–2 s after the real change (scraper poll)
puts the first 1–2 s of song B into song A's run, with A's Samplette metadata passed by `metadata_for_run`. ±250 ms is the ruling,
so not F7's to change; record it as a follow-up for F10 (measure scraper latency) and possibly a wider guard.

**m4. One-entry Samplette timeline on a two-song buffer gives no doubt.** Region 90–115 s across an unscraped change:
`reasons == ()`, track A, A's metadata used. Same residual as T05 but quieter (T05 at least gets `TIMELINE_MISSING`). Nothing F7
can see without audio novelty; list it beside T05 in bench.md §6 so assurance X02 covers it too.

## Nits
- `cut.py:135`: all-NaN float block emits a numpy RuntimeWarning; peak becomes 1.0 (safe). Use `np.errstate`/`np.isnan` check.
- `segment.py:280` `_region_peak` is a one-line wrapper; inline it.

## Adversarial tests used (scratch, not committed)
`test_region_almost_all_silence_no_doubt`, `test_region_leading_silence_no_doubt` (M1);
`test_peak_mismatch_large_not_noted` (M2); `test_sr_mismatch_leaves_clip` (m1); `test_one_entry_two_songs_no_gap` (m4);
`test_cut_off_by_one`, `test_bsf_missing_ring_wrap_inside_buffer`, `test_timeline_jitter_flicker`, `test_float_nan_region_peak`,
`test_one_silent_channel_quiet_song_split` (behaviour OK). Each M/m test asserts the current (wrong) behaviour; flip the
assertion when fixing.

## Author response (R1 fixes)

| # | Status | Where |
|---|---|---|
| M1 | **Fixed** per leader ruling. `region_active_s` is measured on the region. < 1.0 s active → red `CLIP_TOO_SHORT`; leading/trailing silence > 1.0 s or < 50 % active → yellow `REGION_HAS_GAP`. Your two cases are now red (`test_m1_region_almost_all_silence_is_red`, `test_m1_region_silence_then_a_little_of_b_is_red`), plus edge tests. | `segment.py` plan_segment |
| M2 | **Fixed** per leader ruling: note + ERROR log at > 6 dB (factor 2) or zero vs non-zero. It stays a note, not a level change (leader). 0.71 vs 0.10 is noted. | `_peaks_disagree` |
| m1 | **Fixed**: `prepare()` checks rate, frames and channels with `sf.info` before `cut_clip`; tested that no clip.wav is left. | `prepare` |
| m2 | **Logged**: grid-bound silence is documented in bench.md; the confidence.md row note is for whoever edits that table (F5). | bench.md §7 |
| m3 | **Logged** as a follow-up for F10 (measure scraper latency, maybe widen the guard). | bench.md §7 |
| m4 | **Logged** beside T05 in bench.md §6 for assurance X02. | bench.md §6 |
| nit NaN | **Fixed**: non-finite block → peak 1.0 with no RuntimeWarning. | `cut.py` |
| nit `_region_peak` | **Fixed**: inlined. | |

Tests: 150 passed in segment, 867 passed in the service suite; ruff clean.

## Re-review at 58f4429 (2026-12-21)

**Verdict: APPROVE.** Both majors are fixed and the leader's two rulings hold under my own edge cases. 150/150 F7 tests pass.

| R1 finding | Status | Evidence |
|---|---|---|
| M1 mostly-silent region | Fixed | 0.1 s and 0.2 s of music in a 30 s region now give red `CLIP_TOO_SHORT` (`segment.py:373-386`). |
| M2 peak cross-check | Fixed | Note above 6.02 dB: meta 0.21 and 0.05 noted against a sample peak of 0.10; 0.19 and 0.06 not noted. |
| m1 cut before validation | Fixed | A rate mismatch raises before any `clip.wav` exists (`segment.py:462-471`). |
| m2-m4 | Logged | In bench.md, as agreed. |
| Nits | Fixed | NaN peak with no warning; `_region_peak` inlined. |

Rulings checked with adversarial cases (buffer: A 0-60 s, silence 60-100 s, B 100-180 s; 8 kHz):

| Region | Expected by ruling | Got |
|---|---|---|
| 70-101.0 (1.0 s active) | not short; gap | `REGION_HAS_GAP` (yellow) |
| 70-101.05 (1.05 s active) | gap | `REGION_HAS_GAP` |
| 58.9-61.0 (1.0 s trailing silence) | nothing ("over 1.0 s") | nothing |
| 58.9-61.1 (1.1 s trailing) | gap | `REGION_HAS_GAP` |
| 98.95-110 (1.05 s leading) | gap | `REGION_HAS_GAP` |
| 99.0-110 (1.0 s leading) | nothing | nothing |
| 45-75 (exactly 50% active) | gap through the trailing edge | `REGION_HAS_GAP` |
| 20 x (1.0 s music + 1.2 s silence), 43 s | 45% active, no 1.5 s run: gap | `REGION_HAS_GAP` |
| 59.5-60.4 (0.9 s clip) | short | `CLIP_TOO_SHORT` |
| −55 dBFS fade inside the region | counts as silence (R1-safe) | as expected |

Remaining minors (non-blocking):
- **m5. Edge silence is measured on the region's 50 ms grid, and the partial last frame is dropped** (`segment.py:375-379`).
  With a region of 58.93-61.07 s (1.07 s of true trailing silence), only 20 whole frames are counted (1.0 s), so nothing is
  raised. Edge silences between 1.0 s and about 1.1 s can be missed. This is the same grid trade-off as m2. Either log it beside
  m2, or count the dropped tail frame as silent when its RMS is below the threshold, as `silence_runs` already does.
- **m6. The F5 reason texts are now stale** (`scoring/rules.py`, merged from main). The `CLIP_TOO_SHORT` text says "under 1.0 s",
  but the code now also fires below 1.0 s of active audio. The `REGION_HAS_GAP` text says "straddles a silence run", but the code
  now also fires on edge silence and under 50% active. Update both, and docs/confidence.md, when F12 wires F7 in.
