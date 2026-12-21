# F7 test plan: segmentation + clip cut

Written from the spec (§4.1 segmentation, §4.7 T8/T9, §6 F7, S3 results, Wave 1 clarifications on SILENT_CAPTURE, `buffer_start_frame`, `clamped_start`, followup C8) before F7 code. Author: assurance. Date 2026-12-21.
F7 decides which audio the analyzer sees and which audio Live gets. A wrong cut or a wrong boundary is a wrong answer with a valid-looking signal, so F7 is an R1 feature even though it never assigns a level.

Legend. Auto: **U** = pytest on generated buffers (no models), **H** = hypothesis, **F** = file/format check with `soundfile` plus macOS `afinfo` where available, **S** = scripted by assurance, **X** = cross-feature at integration time, **M** = manual.
Priority: **P0** = R1 / data loss / wrong audio, **P1** = correctness, **P2** = polish.
Buffer builder (shared helper): `make_buffer(segments=[(label, dur_s, kind)], sr, channels, bit_depth)` where `kind` is a tone at a distinct pitch (so any cut error is identifiable by a spectral peak), noise, silence, or a click track. Timeline built from labels. All frame arithmetic is in integer frames.

## R1. Paths where a wrong answer could come out green, or a failure could go silent

| # | Path | Case |
|---|---|---|
| R1-1 | **Timeline frame offset**: F3 timeline frames are absolute since arming; region frames are buffer-relative; `buffer_start_frame` relates them. If F7 treats both as buffer-relative, the boundary lands in the wrong place once the ring has wrapped; the segment then holds two songs and the result can be green | F7-B05..B09 |
| R1-2 | Track boundary inside the region missed (off-by-one, boundary exactly at in/out frame, frame beyond buffer, unsorted or duplicate timeline) so `REGION_SPANS_TRACKS` is not raised | F7-B01..B04, B10..B14 |
| R1-3 | Boundary stamped late/early relative to the audio (content-script event time vs. audible change; `mark_latency_ms`), so a few seconds of the previous song stay in the segment | F7-B15..B17 |
| R1-4 | Region straddles a silence gap (two songs, or a drum break gap) with no track event; the "run" picks one side and nothing flags it | F7-S08..S10 |
| R1-5 | Silent capture analysed: `peak == 0` in meta, or audio all zeros with `peak` missing, or digital silence only in the region (not the whole buffer) | F7-Z01..Z07 |
| R1-6 | `active_s` computed with a different definition than F4/F5 (frame size, dBFS reference, mono mix) so `active_s >= 30` gates (B-G1, K-G1) pass or fail wrongly | F7-A01..A06 |
| R1-7 | Segment is not a subset of the run (window shifting bug at run edges) | F7-G01..G08, H01 |
| R1-8 | `clip.wav` not frame-exact (off-by-one at in/out, rate/depth/channel conversion, dither, gain change, header lies): Live gets different audio from the analysed region, so warp markers sit on the wrong beat while the readback says OK | F7-C01..C12 |
| R1-9 | `TIMELINE_MISSING` not raised for an empty/absent timeline, or raised for a valid single-track timeline; a non-Samplette tab silently treated as "one clean track" and gets green | F7-T01..T06 |
| R1-10 | `clamped_start` / `dropped_quanta` / `playback_rate` lost between F7's context and the signals `health` block (the CAPTURE_DROPOUTS yellow never fires) | F7-X05 |
| R1-11 | Failure inside F7 (bad frames, exception, unreadable WAV) swallowed and a default segment (whole buffer) used | F7-E01..E08 |
| R1-12 | Clip shorter than one beat (C8) reaches F5, which then places an anchor past the clip end | F7-L01..L05 |
| R1-13 | Non-determinism: same input yields different segment or `clip.wav` bytes on retry (analysis retries must agree; the gate re-scores snapshots) | F7-D01..D04 |

## Acceptance criteria mapped to cases

| AC (§6 F7) | Cases |
|---|---|
| T8: song A 0-100 s, B 100-180 s, region in B: segment within B | F7-B01 |
| T9: region crosses the boundary: system red `REGION_SPANS_TRACKS`; clip still inserted | F7-B02, B03 |
| Silence split | F7-S01..S10 |
| `TIMELINE_MISSING` | F7-T01..T06 |
| `SILENT_INPUT` | F7-Z01..Z07 |
| `clip.wav` frame-exact to the region | F7-C01..C12 |
| Followup C8 (clip shorter than a beat) | F7-L01..L05 |

## Interface assumed (flag if the author chooses otherwise: **Ambiguity** A1)

`segment(audio, meta) -> SegmentPlan{start_s, end_s, active_s, bounded_by:[track|silence|end|start], system_reasons:[{code,level}], run:(start_s,end_s), skip_analysis:bool}`; `cut_clip(buffer_path, meta, dest_dir) -> ClipInfo{path, frames, sr, channels, sha256}`. Times are in seconds from the start of the **buffer**; `clip.wav` coordinates are for F4/F5.

## B. Track boundaries (T8, T9 and the offset hazard)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-B01 | **T8**: 180 s buffer, A 0-100 s, B 100-180 s, region 120-150 s in B, `buffer_start_frame` 0 | `segment` within [100, 180]; `bounded_by` includes `track`; no system red | U | P0 |
| F7-B02 | **T9**: region 90-115 s (crosses 100 s) | System red `REGION_SPANS_TRACKS`; run = side with the larger share (B: 15 s vs A: 10 s); segment within B | U | P0 |
| F7-B03 | T9 clip still produced: `clip.wav` exists, exact region (both songs), `skip_analysis` false, result is meant to be inserted | Pass | U | P0 |
| F7-B04 | Region crosses a boundary with an exact tie (region 95-105) | Deterministic choice (document it; earlier side, or flagged both). Same input same output | U | P1 |
| F7-B05 | Ring wrapped: `buffer_start_frame = 7 200 000`, timeline frames absolute (track B starts at frame 12 000 000), buffer-relative boundary = 4 800 000 | Boundary found at buffer frame 4 800 000; segment excludes track A | U | P0 |
| F7-B06 | Same as B05 but boundary absolute frame < `buffer_start_frame` (track change before the oldest audio kept) | Ignored for segmentation (outside buffer); the track entry that is current at buffer frame 0 is the starting track; no crash, no negative index | U | P0 |
| F7-B07 | `buffer_start_frame` missing (older client) | Defined: treated as 0 with a logged WARNING, or `TIMELINE_MISSING`-class yellow. Never silent. **Ambiguity** A2 | U | P0 |
| F7-B08 | `buffer_start_frame` not 0 with a timeline that was written as buffer-relative (the bug the author could make): craft inputs where both interpretations give different segments; assert only the absolute interpretation passes B05 | B05 passes, wrong-model fixture fails | U | P0 |
| F7-B09 | Sample-rate scaling: frames at 44.1 kHz and 96 kHz; boundary seconds identical for the same wall time | Pass | U | P1 |
| F7-B10 | Boundary exactly at `in_frame` | Region starts at the new track: no `REGION_SPANS_TRACKS`; segment within the new track | U | P0 |
| F7-B11 | Boundary exactly at `out_frame` and at `out_frame - 1`, `in_frame + 1` | At `out_frame`: not spanning; at `out_frame-1` and `in_frame+1`: spanning (1 frame). Pin the rule: boundary strictly inside `(in, out)` spans | U | P0 |
| F7-B12 | Same `youtube_id` repeated in consecutive timeline entries (re-emitted on pause/seek) | Not a boundary | U | P0 |
| F7-B13 | A, B, A pattern (same id reappears): two boundaries | Both are boundaries | U | P1 |
| F7-B14 | Timeline unsorted, duplicate frames, negative frame, frame > buffer end, non-`track` kinds (`seek`, `pause`, `rate`) | Sorted/deduped; out-of-range ignored with a logged warning; reserved kinds ignored (F21), never treated as boundaries | U | P1 |
| F7-B15 | Boundary stamped N ms before/after the audible change (tone change at 100.000 s, timeline 99.850 / 100.150) | Segment excludes a guard of `boundary_guard_s` (config) either side, or the plan documents tolerance. At least: tail of A within 0.3 s of the boundary is not >5% of the segment energy. **Ambiguity** A3 | U | P0 |
| F7-B16 | Region starts 0.2 s after a boundary (inside guard) | Segment starts after the guard; no REGION_SPANS_TRACKS (the region itself is B) | U | P1 |
| F7-B17 | `mark_latency_ms` > 0: marks are already compensated by F3; F7 must not apply it twice | Region frames used as given | U | P0 |
| F7-B18 | Three tracks in a 180 s buffer, region in the middle one (short, 40 s) | Segment equals that track (< 120 s); `bounded_by:[track,track]` | U | P1 |
| F7-B19 | Region wider than a track and covering 3 tracks | System red; run = largest share; segment inside it | U | P1 |

## S. Silence splits

Silence = 50 ms mono frames with RMS < -50 dBFS, runs >= 1.5 s (`silence_min_s`).

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-S01 | Song, 2.0 s digital silence, song; region in the second | Segment within the second; `bounded_by` has `silence` | U | P0 |
| F7-S02 | Silence of 1.49 s vs 1.50 s vs 1.51 s | Boundary at >= 1.5 s only (pin the inclusive rule) | U | P1 |
| F7-S03 | Level threshold: 60 dB noise floor at -51 dBFS vs -49 dBFS | -51 counts as silence, -49 does not (pin the strict rule) | U | P1 |
| F7-S04 | Quiet intro (-45 dBFS) is not silence; fade-out to -60 dBFS for 1.4 s then music returns: no split | Pass | U | P1 |
| F7-S05 | Silence at the buffer start and end (leading/trailing) | Not a boundary that shrinks the segment below the audio; `active_s` excludes it | U | P1 |
| F7-S06 | Multiple silences; the run containing the region centre is chosen | Pass | U | P1 |
| F7-S07 | Intentional silence inside one song (sample with a 2 s rest) splits the song into two runs; region straddles it | See S08 | U | P0 |
| F7-S08 | **Region straddles a silence run** (no track event) | Not silently green: a defined system level (yellow reason e.g. `REGION_SPANS_SILENCE`, or the larger-share rule with `bounded_by` showing it). **Ambiguity** A4: the spec only names the track case. R1: assurance expects at least yellow because the clip may hold two sources | U | P0 |
| F7-S09 | Region entirely inside a silence run plus <1 s of audio | `SILENT_INPUT` red | U | P0 |
| F7-S10 | Dithered silence (+/-1 LSB noise) is silent at s24 (-138 dBFS) | Silence | U | P1 |
| F7-S11 | Stereo with one channel silent and one active: mono mix RMS halves (-6 dB): threshold decision pinned and equal to F4's `active_s` helper | Same function used | U | P1 |
| F7-S12 | Performance: 180 s stereo 96 kHz silence detection | < 0.5 s | U | P2 |

## G. Segment window

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-G01 | Run 180 s, region centre 90 s, `max_s` 120 | Segment [30, 150] | U | P0 |
| F7-G02 | Region centre near the run start (10 s): window shifted, not shrunk | [0, 120] | U | P0 |
| F7-G03 | Region centre near the run end (175 s of 180) | [60, 180] | U | P0 |
| F7-G04 | Run shorter than 120 s (70 s) | Segment = whole run | U | P0 |
| F7-G05 | Region longer than 120 s (150 s) | Segment is 120 s around the centre; documented that the region is wider than the segment; **clip is still the full region** | U | P1 |
| F7-G06 | Region centre computed in integer frames; odd-frame regions | No float drift; segment bounds are multiples of the frame period | U | P2 |
| F7-G07 | `max_s` from config 60 / 120 / 0 / negative | Honoured; invalid rejected at load | U | P2 |
| F7-G08 | Segment always intersects the region (when not red) and lies within run | Property H01 | H | P0 |
| F7-G09 | Segment shorter than 20 s: S-KEY single window; `active_s` < 30 yields no green downstream. F7 only needs to report `active_s`; check the number | Pass | U | P1 |

## A. active_s

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-A01 | 60 s tone at -20 dBFS: `active_s` = 60.0 +/- 0.05 | Pass | U | P0 |
| F7-A02 | 29.9 s active in a 60 s segment (rest silent): `active_s` = 29.9 +/- 0.05 so T10 can hold downstream | Pass | U | P0 |
| F7-A03 | Same helper as F4 (`audio/io.py`, 50 ms frames, -50 dBFS): identical value on the shared fixtures; import path is the same function, not a copy | Equal | U/S | P0 |
| F7-A04 | `active_s` counts frames within the **segment**, not the region and not the buffer | Pass | U | P0 |
| F7-A05 | -50.0 dBFS boundary frame (RMS exactly threshold) | Pinned (strict `<` is silent) | U | P1 |
| F7-A06 | `active_s < 1` -> `SILENT_INPUT` red, `skip_analysis` true; `active_s` exactly 1.0 -> not silent | Pass | U | P0 |

## T. Timeline, non-Samplette tabs

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-T01 | `timeline: []` | `TIMELINE_MISSING` system yellow; segment limited only by silence and buffer edges | U | P0 |
| F7-T02 | Timeline of one entry at frame 0 (valid Samplette track) | No `TIMELINE_MISSING` | U | P0 |
| F7-T03 | Timeline of one entry at frame 0 with null `youtube_id` and title (non-Samplette tab, per F3-R16) | Treated as missing: `TIMELINE_MISSING` yellow. **Ambiguity** A5: F3-R16 allows `[]` or one frame-0 entry for a non-Samplette tab | U | P0 |
| F7-T04 | Entries only of reserved kinds (`seek`, `pause`) | As empty: `TIMELINE_MISSING` | U | P1 |
| F7-T05 | Timeline missing and buffer holds two songs separated by no silence (a crossfade) | Yellow only; **the analyzer cannot know**: record as the known residual R1 risk for F21; the downstream rules (phase jumps, estimator disagreement) must catch it. Cross-feature check X02 | U/X | P0 |
| F7-T06 | System yellow plus other signal: system level only affects the clip level; F7 never sets bpm/key level | Pass | U | P1 |

## Z. Silent and damaged input

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-Z01 | `capture_health.peak == 0` and audio all zeros | Red `SILENT_CAPTURE`; `skip_analysis` true; clip.wav still written (user's region; so the red track appears) | U | P0 |
| F7-Z02 | `peak == 0` in meta but audio actually has signal (client lied/bug) | Disagreement logged ERROR; do not trust meta alone: either red `SILENT_CAPTURE` (conservative) or recompute from samples. Never green. **Ambiguity** A6 | U | P0 |
| F7-Z03 | `peak` null/absent and audio all zeros | `SILENT_INPUT` red (via `active_s`) | U | P0 |
| F7-Z04 | `peak` tiny but nonzero (1e-6, one LSB) | Not `SILENT_CAPTURE`; `SILENT_INPUT` fires through `active_s < 1` | U | P0 |
| F7-Z05 | Region silent but the rest of the buffer loud (peak is over the region per Wave 1) | Red (region peak 0). Region peak computed from samples = meta peak | U | P0 |
| F7-Z06 | Region loud but the rest silent | Not red from silence; segment small; `active_s` computed | U | P1 |
| F7-Z07 | `tab_muted: true` with `peak > 0` | No effect on level (charter 2026-12-21: peak only) | U | P0 |
| F7-Z08 | Dropped quanta: `dropped_quanta > 0` | System yellow `CAPTURE_DROPOUTS` (F7 reports it; if the scorer owns it, F7 forwards the count unchanged) | U | P1 |
| F7-Z09 | `clamped_start: true` | Recorded to context; no crash; surfaced in warnings. **Ambiguity** A7: no reason code in the spec | U | P1 |
| F7-Z10 | DC offset/ constant non-zero sample: RMS high but not music | Counted active (known limitation); documented | U | P2 |

## C. Clip cut (`cut.py`)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-C01 | Buffer 48 kHz stereo s24, region [in, out): `clip.wav` frame count == `out - in` exactly | Equal | U | P0 |
| F7-C02 | Sample identity: decoded int32 samples of clip == buffer slice for every frame (no float round trip, no dither, no gain) | Bit-exact; sha256 of PCM data matches | U | P0 |
| F7-C03 | Sentinel test: buffer where frame i has value i (mod 2^23); first and last clip samples are `in` and `out-1` | Pass | U | P0 |
| F7-C04 | Sample rates 44.1, 48, 88.2, 96 kHz preserved (no resample at cut; resampling is the analyzer's) | Header sr == meta sr | U | P0 |
| F7-C05 | Mono and stereo; > 2 channels (surround device) | Preserved; > 2 channels rejected or preserved with a defined result | U | P1 |
| F7-C06 | 24-bit header: PCM format tag, block align, byte rate, `WAVE_FORMAT_EXTENSIBLE` only if needed; `soundfile` reads `PCM_24`; macOS `afinfo` reports it; Live loads it (F20) | Pass | F | P0 |
| F7-C07 | Region at buffer start (`in_frame == 0`) and end (`out_frame == frames`) | Full edge included | U | P0 |
| F7-C08 | Region of 1 frame, 1 ms, 100 ms | Valid file, correct frames (analysis then red `TOO_SHORT` downstream) | U | P1 |
| F7-C09 | `out_frame > frames`, `in_frame >= out_frame`, `in_frame < 0` | Typed error; capture ends in a red `ANALYSIS_FAILED`-style result. **Never clamped** (F6 also rejects these at ingest; defense in depth) | U | P0 |
| F7-C10 | Atomic write: tmp + fsync + rename; crash (kill) mid-cut leaves no partial `clip.wav`; rerun creates it | Pass | U/FI | P0 |
| F7-C11 | Write-once: existing `clip.wav` with identical bytes -> reuse (hash check); existing but different bytes (corrupt/truncated) -> error or regenerate, never silently used | Pass | U | P0 |
| F7-C12 | Output location and name match F6's library layout and `result.v1` `clip_path`; absolute path, no `..` or symlink | Pass | U/X | P0 |
| F7-C13 | Memory: cut a 180 s 96 kHz stereo s24 buffer with RSS < 150 MB (stream, do not load all as float64) | Pass | U | P2 |
| F7-C14 | `clip_aligned.wav` is NOT produced (clip_mode region; aligned was dropped per S2) | Absent | U | P2 |
| F7-C15 | Playback sanity: clip of a 440 Hz sine region has 440 Hz +/- 1 Hz and no discontinuity at the ends (zero-cross not forced; no fades added) | Pass | U | P1 |

## L. Clip length sanity (followup C8)

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-L01 | Context passed to F5 carries `clip_len_s` (clip frames / sr) | Equal to the region length | U | P0 |
| F7-L02 | Clip shorter than 1 s, shorter than one beat at 60 BPM (1 s) | A defined flag (yellow reason or `skip warp`) so F5 never anchors past the end. **Ambiguity** A8: owner of the reason code | U | P0 |
| F7-L03 | `clip_len_s` vs `active_s` of the clip portion: region silent but segment active (e.g. the user marked a gap) | Flagged (the clip the user gets is silent) | U | P0 |
| F7-L04 | Region < 30 s but segment > 30 s: `active_s` is for the segment (R1: that is by design; region length is separately reported) | Both reported distinct | U | P1 |
| F7-L05 | Region 300 ms with anchor at 250 ms | F5 receives `clip_len_s` 0.3 and applies its own guard (cross-feature X06) | X | P1 |

## E. Errors and robustness

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-E01 | Unreadable/corrupt WAV | Typed error `UnsupportedAudio`; no default segment | U | P0 |
| F7-E02 | WAV frames != meta frames | Typed error (F6 rejects earlier; F7 asserts independently) | U | P0 |
| F7-E03 | NaN/Inf: not possible in PCM; float WAV rejected | Pass | U | P1 |
| F7-E04 | Meta with `region` outside timeline domain, negative `buffer_start_frame` | Typed error | U | P1 |
| F7-E05 | Exceptions are not caught and converted to "use the whole buffer" | grep/AST check: no bare `except` returning a default | S | P0 |
| F7-E06 | Truncated file (data chunk shorter than header) | Error | U | P0 |
| F7-E07 | 8 hours worth of frame arithmetic: int64, no overflow at `frame * 1e6` | Pass | U | P2 |
| F7-E08 | Concurrent cuts of two captures into different dirs | No shared tmp name collision | U | P1 |

## D. Determinism

| ID | Case | Expected | Auto | Pri |
|---|---|---|---|---|
| F7-D01 | Segment plan identical across 5 runs and across Python hash seeds | Equal | U | P0 |
| F7-D02 | `clip.wav` bytes identical across two cuts (header has no timestamp) | Equal sha | U | P0 |
| F7-D03 | Result independent of thread count/BLAS | Equal | U | P2 |
| F7-D04 | Plan JSON round-trips through `signals`/`result.segment` fields exactly (`start_s`, `end_s`, `active_s`, `bounded_by`) and validates `result.v1` | Pass | U | P0 |

## H. Property tests

| ID | Property |
|---|---|
| F7-H01 | For random timelines/buffers: segment within [run] within [buffer], intersects the region unless red, `end - start <= max_s`, and never contains a track boundary other than at its own edges |
| F7-H02 | Shifting `buffer_start_frame` and all timeline frames by the same constant leaves the plan unchanged |
| F7-H03 | Removing a boundary that lies outside the segment's run never changes the segment |
| F7-H04 | Appending audio after the run end never changes the segment of a region well inside it |
| F7-H05 | `cut` then decode equals slice for random sr/channels/depth/regions |

## Integration (neighbors)

| ID | Case | Neighbors | Auto |
|---|---|---|---|
| F7-X01 | F3 real capture (Playwright artifact: two samples back to back, one ring wrap) -> meta + WAV -> F7: boundary in the right place by ear/tone | F3 | X |
| F7-X02 | F7 -> F4 estimators -> F5 on a two-song buffer with no timeline (crossfade): result must not be green. Document what actually happens | F4, F5 | X |
| F7-X03 | F7 feeds F5 `signals.health`: `region_spans_tracks`, `timeline_present`, `dropped_quanta`, `playback_rate`; rule rows fire | F5 | X |
| F7-X04 | F6 stub swapped for F7 cut: the stub's clip equals F7's clip (sha) | F6 | X |
| F7-X05 | End to end health plumbing (R1-10): upload with `dropped_quanta 3` -> system yellow `CAPTURE_DROPOUTS` in `result` | F5, F6 | X |
| F7-X06 | Warp C8: 300 ms clip through F5 and F8 plan validation; no marker beyond the clip end | F5, F8 | X |
| F7-X07 | `clip.wav` loads in Live at the real path (SELFTEST fixture uses an F7-cut clip) | F2, F20 | M |

## What the author's bench must show (`.team/features/F7/bench.md`)

1. pytest output with counts; the generated-buffer builder committed so assurance can reuse it.
2. A table of T8/T9 and the offset case B05: segment start/end, `bounded_by`, system reasons, for both the correct and a deliberately wrong (buffer-relative) interpretation, showing the test catches the wrong one.
3. Spectral proof for cut: a three-tone buffer cut at known frames, peaks reported; sha256 of PCM data of buffer slice vs clip.
4. `afinfo`/`soundfile` header dump of a cut clip at 44.1 and 48 kHz; confirmation Live-compatible format (F20 does the load).
5. Timing and RSS for a 180 s 96 kHz stereo buffer (segment + cut).
6. The decisions taken on A1..A8, and an explicit statement of what happens when the timeline is missing and the buffer holds two songs.

## Ambiguities and spec gaps for the leader

- **A1.** Function signatures and the `SegmentPlan` shape (what F5/F12 consume).
- **A2.** Missing `buffer_start_frame` on older meta: default 0 or yellow?
- **A3.** No boundary guard or tolerance for timeline stamp jitter; the content-script event can precede or follow the audible change.
- **A4.** Region straddling a silence run with no track change has no named reason or level. R1 recommends yellow at least.
- **A5.** A non-Samplette tab's one-entry timeline: is it `TIMELINE_MISSING`?
- **A6.** Meta `peak` untrusted: recompute from samples? The charter says peak decides SILENT_CAPTURE.
- **A7.** `clamped_start` has no reason code or level in §4.4.
- **A8.** Clip-too-short reason code and owner (followup C8 says F7 "when it builds the context").
- **A9.** The `max_s` window centred on the region assumes the region is typical; for a 30 s region in a 4-min-looking buffer the first 60 s of the song may be drums only; no rule exists. Not a defect: recorded for F11 labels.

## Counts

About 105 cases: 19 boundary, 12 silence, 9 window, 6 active, 6 timeline, 10 silent input, 15 cut, 5 length, 8 error, 4 determinism, 5 properties, 7 integration; plus the 13-row R1 table.
