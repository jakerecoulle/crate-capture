# F7 bench: segmentation + clip cut

Branch `team/f7-segment`, macOS arm64, Python 3.12 via `uv`. 2026-12-21.

## 1. Tests

```
cd service
uv run pytest -q tests/unit/segment          # 150 passed in 1.71 s (after review R1 fixes)
uv run pytest -q -m "not slow and not mac"   # 867 passed (whole service suite, main merged)
uv run ruff check src tests && uv run ruff format --check src tests   # clean
```
`test_segment.py` 83, `test_cut.py` 49, `test_properties.py` 4 (hypothesis: H01 300 examples, H02/H04 100, H05 40).
Buffer builder for assurance: `service/tests/unit/segment/buffers.py` (`make_buffer`, `make_meta`, `write_wav`, `ramp_pcm24`).

## 2. Boundaries (T8, T9, ring wrap B05), `uv run python tests/unit/segment/bench_f7.py`

Buffer: song A 0–100 s, song B 100–180 s, 8 kHz. Timeline frames are absolute (F3), `buffer_start_frame` relates them.

| case | seg start s | seg end s | bounded_by | reasons |
|---|---|---|---|---|
| T8 region 120-150 | 100.25 | 180.00 | track,end | - |
| T9 region 90-115 | 100.25 | 180.00 | track,end | REGION_SPANS_TRACKS |
| B05 bsf=7.2M, region 120-150 (absolute, correct) | 100.25 | 180.00 | track,end | - |
| B05 bsf=7.2M, region 120-150 (WRONG: read as buffer-relative) | 60.00 | 180.00 | max,end | META_INCOMPLETE, TIMELINE_MISSING |
| B05 bsf=7.2M, region 90-115 (absolute, correct) | 100.25 | 180.00 | track,end | REGION_SPANS_TRACKS |
| B05 bsf=7.2M, region 90-115 (WRONG: read as buffer-relative) | 42.50 | 162.50 | max,max | META_INCOMPLETE, TIMELINE_MISSING |

The wrong interpretation puts timeline frames past the buffer end. F7 then discards the timeline and raises
`META_INCOMPLETE` + `TIMELINE_MISSING` (yellow) rather than trusting it. `test_ring_wrap_absolute_frames_are_rebased`
fails for an implementation that ignores `buffer_start_frame` (its boundary would be 7.2M+800k, not 800k).
The 100.25 s start is the ±250 ms guard (ruling A3).

## 3. Cut exactness: three-tone buffer (220/440/880 Hz, 3 s each, 48 kHz stereo s24)

| cut | frames | peak Hz | sha256(buffer PCM slice) == sha256(clip PCM) |
|---|---|---|---|
| a [0, 144000) | 144000 | 220.00 | True |
| b [144000, 288000) | 144000 | 440.00 | True |
| c [288000, 432000) | 144000 | 880.00 | True |

Also covered by tests: sentinel ramp (frame i = i), first/last sample = `in`/`out-1`; 44.1/48/88.2/96 kHz × s16/s24/s32/float32
× 1/2/6 channels bit-equal; 1-frame clip; region at buffer edges; hypothesis H05.

## 4. Headers

```
soundfile 44100: rate=44100 ch=2 format=WAV subtype=PCM_24 frames=44100
  header: RIFF WAVE fmt_tag=1 block_align=6 bits=24
  afinfo: 2 ch, 44100 Hz, lpcm 24-bit little-endian signed integer | 1.000000 sec | 44100 packets
soundfile 48000: rate=48000 ch=2 format=WAV subtype=PCM_24 frames=48000
  header: RIFF WAVE fmt_tag=1 block_align=6 bits=24
  afinfo: 2 ch, 48000 Hz, lpcm 24-bit little-endian signed integer | 1.000000 sec | 48000 packets
```
Plain PCM (tag 1), same as the F2 SELFTEST fixtures. Live load is F20's check.

## 5. Speed and memory (180 s, 96 kHz, stereo, s24: the worst case)

| step | time | peak RSS |
|---|---|---|
| `cut_clip` whole buffer (streamed, 64 k-frame blocks) | 0.43 s | 50 MB (interpreter + numpy included) |
| `prepare` = cut 60 s region + `io.load_audio` + plan | 0.39 s | 532 MB |
| `silence_runs` on 180 s 96 kHz mono | 0.018 s | - |

The 532 MB comes from F4's `io.load_audio` (float32 stereo read, then mono) and `io.frame_dbfs` (float64 copy). F7 reuses them
unchanged so `active_s` is the same function as F4's. At the usual 48 kHz it is about half. Well inside the 2 GB child budget.

## 6. Decisions (wave2 rulings A1–A9 applied)

| # | Decision |
|---|---|
| A1 | `SegmentPlan` frozen dataclass, shape in plan.md. `prepare()` is the one call for F12. |
| A2 | Missing `buffer_start_frame` → 0 + yellow `META_INCOMPLETE`. Timeline frames at/after the buffer end → timeline discarded + `META_INCOMPLETE` + `TIMELINE_MISSING`. |
| A3 | ±250 ms guard excluded from runs. A boundary within 250 ms of `in` or `out` → yellow `TRACK_BOUNDARY_NEAR`. A boundary strictly inside `(in, out)` → red `REGION_SPANS_TRACKS`. |
| A4 | A silence run strictly inside the region (audio on both sides) with no track change → yellow `REGION_HAS_GAP`. The run is the side with the larger share. |
| A5 | No track entry with a youtube_id or title → `TIMELINE_MISSING` (yellow). |
| A6 | The peak is recomputed from the cut's samples over every channel. 0 → red `SILENT_CAPTURE`. A disagreement with the meta peak → note `PEAK_MISMATCH` + ERROR log. |
| A7 | `clamped_start` → yellow `REGION_CLAMPED`. |
| A8 | Clip < 1.0 s → red `CLIP_TOO_SHORT`, `skip_analysis`. |
| tie | Exact tie between two runs → the earlier one. |
| meta | `metadata_for_run`: Samplette tempo and key are used only when the Samplette youtube_id equals the run's track. Otherwise they are dropped with a note. Stops another song's metadata from setting the value through M4. |

| M1 (review) | The region itself is measured too (`region_active_s`). Active audio in the region < 1.0 s → red `CLIP_TOO_SHORT`. Leading or trailing silence > 1.0 s, or < 50 % active → yellow `REGION_HAS_GAP`. 0.1 s music + 29.9 s silence → red. |
| M2 (review) | `PEAK_MISMATCH` note (+ ERROR log) when meta peak and sample peak differ by > 6 dB or zero vs non-zero. Note only, no level change. |
| m1 (review) | `prepare()` checks rate, frames and channels against the file before cutting: no clip.wav is written for a rejected meta. |

**Timeline missing + two songs, no gap (T05).** Result: only `TIMELINE_MISSING` (yellow). F7 cannot see a crossfade. This is the known
residual risk: phase jumps, estimator disagreement and the yellow cap are what stop it being green. Assurance X02 checks it.

**One-entry Samplette timeline + an unscraped track change (review m4).** Quieter than T05: no reason at all, and the first
track's metadata is used. F7 has no audio-novelty detector; same residual as T05, assurance X02 should cover both.

## 7. Known weaknesses / for the leader

- The five new codes are in F5's `REASONS` on main (e8e9fba, merged here).
- The segment constants live in `SegmentParams` defaults because `thresholds.toml` has no `[segment]` table and F5's loader is strict.
- Timeline latency beyond ±250 ms (scraper poll, review m3) is not modelled: follow-up for F10 to measure it.
- `SILENT_INPUT` uses F4's mono mix. An anti-phase stereo region is not `SILENT_CAPTURE`, but it is `SILENT_INPUT` (red either way).
- Silence is measured on the 50 ms grid, so a 1.50 s gap that is not aligned to the grid can count as 29 frames and not split (pinned in tests with aligned gaps).
