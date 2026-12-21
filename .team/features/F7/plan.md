# F7 plan: segmentation + clip cut (§4.1)

Branch `team/f7-segment`. Owns `service/src/crate_capture/audio/{segment,cut}.py`, `service/tests/unit/segment/**`.
Follows `.team/design/wave2-rulings.md` (F7 A1–A9), which overrides the spec where they differ.

## Files

| File | Content |
|---|---|
| `audio/cut.py` | `cut_clip()` streaming, frame-exact copy of the region into `clip.wav` (atomic, verified) |
| `audio/segment.py` | `SegmentParams`, `SegmentPlan`, `plan_segment()` (pure, on mono samples), `prepare()` (cut + decode + plan, the one call F12 makes), `metadata_for_run()` |
| `tests/unit/segment/buffers.py` | Shared generated-buffer builder (`make_buffer`, `write_wav`, `make_meta`) for assurance reuse |
| `tests/unit/segment/test_*.py` | Unit + hypothesis tests |
| `tests/unit/segment/bench_f7.py` | Bench script (not collected) |

## Interface (ruling A1: F12 consumes it as written)

```python
SEGMENTER_VERSION = 1   # analyzer_version.segmenter

@dataclass(frozen=True)
class SegmentParams:            # defaults = spec §4.1 + ruling A3 (thresholds.toml has no [segment]; F5 owns it)
    max_s: float = 120.0
    silence_dbfs: float = -50.0   # strict: RMS < -50 dBFS is silent (io.SILENCE_DBFS)
    silence_min_s: float = 1.5    # >= 30 consecutive silent 50 ms frames
    boundary_guard_s: float = 0.25
    silent_active_s: float = 1.0
    clip_min_s: float = 1.0

@dataclass(frozen=True)
class SegmentPlan:              # all frames are BUFFER frames (region coordinates); *_s = frames / sr
    sr: int; buffer_frames: int
    region: tuple[int, int]     # [in, out)
    run: tuple[int, int]        # chosen run
    segment: tuple[int, int]    # analysed audio, subset of run (or of the region on fallback)
    bounded_by: tuple[str, str] # (start edge, end edge) from result.v1 enum
    active_s: float             # io.active_seconds on the segment slice (same helper as F4)
    clip_len_s: float           # (out - in) / sr
    clip_offset_s: float        # (in - seg_start) / sr -> extract_signals(clip_offset_s=)
    timeline_present: bool; region_spans_tracks: bool
    reasons: tuple[str, ...]    # system codes F7 raises (see below), sorted, unique
    skip_analysis: bool         # SILENT_CAPTURE, SILENT_INPUT or CLIP_TOO_SHORT
    track: dict | None          # timeline entry governing the run (naming)
    notes: tuple[str, ...]      # informational (peak mismatch, ignored events, ...)
    def health(meta) -> dict    # signals/1 health block
    def result_segment() -> dict  # result/1 "segment" {start_s,end_s,active_s,bounded_by}
    def caller_reasons() -> tuple # reasons minus SILENT_INPUT / TIMELINE_MISSING / REGION_SPANS_TRACKS
                                  # (F5 derives those from signals.active_s / health; no double count)

plan_segment(mono: np.ndarray, sr: int, meta: dict, params=SegmentParams(), *, region_peak: float | None = None) -> SegmentPlan
cut_clip(buffer_path, in_frame, out_frame, dest_path) -> ClipInfo(path, frames, sr, channels, subtype, sha256, peak)
prepare(buffer_path, meta, clip_path, params=...) -> Prepared(clip: ClipInfo, plan: SegmentPlan, audio: io.Audio)
metadata_for_run(meta, plan) -> (t_meta, k_meta, note | None)
```

## Data flow

1. `cut_clip` streams `[in, out)` from the buffer WAV in 64 k-frame blocks (int32 for PCM_16/24/32, float32 for FLOAT; never a
   float round trip for PCM), writes `clip.wav.<pid>.<rand>.tmp` with the same rate, channels and subtype, fsyncs, re-reads and
   compares the data hash, renames, fsyncs the dir. Computes region peak from all channels (L = -R is not silent).
   Existing `clip.wav` with the same data hash is reused; a different one is replaced (WARNING). Errors: `CutError` (bad region,
   short read, unsupported subtype), `UnsupportedAudio` (unreadable).
2. `io.load_audio(buffer)` -> mono float32 (F4 helper, untouched).
3. `plan_segment`:
   - Validate meta vs audio (frames, rate) and region (`0 <= in < out <= frames`): `SegmentError`, never clamped.
   - Timeline: `track` entries only (other kinds ignored + note). Rebase `frame - buffer_start_frame` (missing -> 0 +
     `META_INCOMPLETE`). Entries at or before 0 describe buffer start. An entry at or past the buffer end means the frame spaces
     disagree: timeline discarded, `TIMELINE_MISSING` + `META_INCOMPLETE`. Boundary = an entry with frame in (0, N) whose identity
     (youtube_id, else title) differs from the previous entry; identity-less entries are always boundaries.
     `timeline_present` = some entry has an identity (ruling A5: one null entry = missing).
   - Excluded zones: each boundary +-0.25 s (guard), each silence run (>= 30 silent 50 ms frames on the io.frame_dbfs grid; a
     silent partial tail extends a run to N). Pieces = buffer minus zones.
   - Run = piece with the largest overlap with the region (tie -> earlier). No overlap (region all silence/guard) -> run = region.
   - Segment = window of `min(max_s, run_len)` centred on the middle of `region ∩ run`, shifted to stay inside the run.
   - `active_s = io.active_seconds(mono[seg])`.
4. Reason codes (system):

| Code | Level | When |
|---|---|---|
| `REGION_SPANS_TRACKS` | red | a boundary strictly inside (in, out) |
| `TRACK_BOUNDARY_NEAR` | yellow | a boundary within 0.25 s of `in` or `out` (inside or outside) |
| `REGION_HAS_GAP` | yellow | a silence run strictly inside the region (no boundary in it); or leading/trailing silence > 1.0 s; or < 50 % of the region active |
| `TIMELINE_MISSING` | yellow | no identified track entry |
| `META_INCOMPLETE` | yellow | `buffer_start_frame` missing, or the timeline does not fit the buffer |
| `REGION_CLAMPED` | yellow | `capture_health.clamped_start == true` |
| `CLIP_TOO_SHORT` | red | clip < 1.0 s, or < 1.0 s of active audio in the region |
| `SILENT_CAPTURE` | red | region peak recomputed from the samples is 0 (samples win; mismatch with meta -> note) |
| `SILENT_INPUT` | red | segment `active_s < 1` |

`CAPTURE_DROPOUTS` / `PLAYBACK_RATE` stay with F5 via `health()` (dropped_quanta, playback_rate forwarded unchanged).

5. `metadata_for_run`: Samplette tempo/key are passed on only when `samplette.youtube_id` equals the run's track id.
   Otherwise (other track, no ids) they are dropped with a note: metadata from another song must never set a value (M4).

## Edge cases
Boundary exactly at `in` / `out` (near, not spanning); ring-wrapped absolute frames; unsorted / duplicate timeline; region
inside silence; region longer than `max_s`; run shorter than `max_s`; mono / stereo / >2 channels; 44.1–96 kHz; s16 / s24 /
float32 (F6 ruling A3); 1-frame region; truncated file; existing clip.wav different; `mark_latency_ms` not re-applied.

## Tests (pytest on generated buffers, hypothesis)
T8, T9 (+ clip still cut), tie, ring wrap + wrong-interpretation fixture, missing `buffer_start_frame`, boundary at in/out/±1,
near-boundary, repeated id, A-B-A, timeline past end, reserved kinds; silence 1.45/1.5 s, -49/-51 dBFS, leading/trailing,
region across gap; window G01–G05; active_s vs F4 helper; TIMELINE_MISSING (empty / null entry / reserved only); peak
cases; clamped; CLIP_TOO_SHORT; cut bit-exactness (sentinel ramp, rates, depths, channels, edges), atomic/reuse/replace,
determinism; result/1 segment validates. Properties: segment ⊆ run ⊆ buffer, length ≤ max_s, no boundary inside segment,
shift invariance of `buffer_start_frame`, cut == slice.

## Bench
`uv run python tests/unit/segment/bench_f7.py`: T8/T9/B05 table (correct vs wrong frame interpretation), three-tone cut spectral
peaks + data sha, header dumps (`afinfo`, soundfile) at 44.1/48 kHz, time + peak RSS for a 180 s 96 kHz stereo s24 buffer.
