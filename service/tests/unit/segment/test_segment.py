"""F7 segmentation on generated buffers (spec §4.1, T8/T9, wave2-rulings F7 A1-A8)."""

from __future__ import annotations

import numpy as np
import pytest

from crate_capture import contracts
from crate_capture.audio import io
from crate_capture.audio.segment import (
    CODES,
    SegmentError,
    SegmentParams,
    metadata_for_run,
    plan_segment,
    prepare,
    silence_runs,
)

from .buffers import make_buffer, make_meta, mono, write_wav

SR = 8000


def ab(sr=SR, a_s=100.0, b_s=80.0):
    y, spans = make_buffer([("A", a_s, "tone:220"), ("B", b_s, "tone:330")], sr)
    return mono(y), spans


def plan(y, sr=SR, **kw):
    return plan_segment(y, sr, make_meta(len(y), sr, **kw))


def secs(p, which="segment"):
    a, b = getattr(p, which)
    return a / p.sr, b / p.sr


# ---------------------------------------------------------------- T8 / T9 and boundaries


def test_t8_region_in_b_segment_within_b():
    y, spans = ab()
    b0, b1 = spans["B"]
    p = plan(y, region_s=(120, 150), tracks=[(0, "A"), (100, "B")])
    assert b0 <= p.segment[0] < p.segment[1] <= b1
    assert p.segment[0] >= b0 + int(0.25 * SR)  # guard
    assert p.bounded_by[0] == "track" and p.bounded_by[1] == "end"
    assert p.reasons == ()
    assert p.level == "green" and not p.region_spans_tracks
    assert p.track == {"youtube_id": "B", "title": None, "artist": None}


def test_t9_region_crosses_boundary_is_red_and_uses_larger_side():
    y, _ = ab()
    p = plan(y, region_s=(90, 115), tracks=[(0, "A"), (100, "B")])
    assert "REGION_SPANS_TRACKS" in p.reasons and p.region_spans_tracks and p.level == "red"
    s, e = secs(p)
    assert s >= 100.25 and e <= 180
    assert not p.skip_analysis  # the clip is still analysed and inserted
    assert p.health(make_meta(len(y), SR, region_s=(90, 115)))["region_spans_tracks"] is True
    assert p.track["youtube_id"] == "B"


def test_t9_larger_share_can_be_the_earlier_side():
    y, _ = ab()
    p = plan(y, region_s=(80, 105), tracks=[(0, "A"), (100, "B")])
    assert secs(p)[1] <= 99.75 and p.track["youtube_id"] == "A"


def test_tie_picks_the_earlier_side_deterministically():
    y, _ = ab()
    ps = [plan(y, region_s=(95, 105), tracks=[(0, "A"), (100, "B")]) for _ in range(3)]
    assert len({(p.segment, p.reasons) for p in ps}) == 1
    assert secs(ps[0])[1] <= 99.75


@pytest.mark.parametrize("bsf", [0, 7_200_000, 123_456_789])
def test_ring_wrap_absolute_frames_are_rebased(bsf):
    y, _ = ab()
    p = plan(y, region_s=(120, 150), tracks=[(0, "A"), (100, "B")], bsf=bsf)
    assert p.boundaries == (100 * SR,)
    assert secs(p)[0] >= 100.25 and "META_INCOMPLETE" not in p.reasons


def test_wrong_interpretation_would_be_caught():
    """B08: timeline written buffer-relative while bsf != 0. Interpreted correctly (absolute), such frames
    rebase to negative values; the boundary vanishes and the segment would hold A. Our test of B05 uses
    absolute frames, so a buffer-relative implementation fails it; here we pin what the correct one does
    with buffer-relative frames: no boundary inside the buffer."""
    y, _ = ab()
    m = make_meta(len(y), SR, region_s=(120, 150), tracks=[(0, "A"), (100, "B")], bsf=0)
    m["capture_health"]["buffer_start_frame"] = 2_000_000  # frames left buffer-relative: inconsistent
    p = plan_segment(y, SR, m)
    assert 100 * SR not in p.boundaries


def test_event_before_buffer_start_describes_frame_zero():
    y, _ = ab()
    bsf = 1_000_000
    m = make_meta(len(y), SR, region_s=(10, 40), tracks=[(100, "B")], bsf=bsf)
    m["timeline"].insert(0, {"frame": bsf - 5000, "kind": "track", "youtube_id": "A"})
    p = plan_segment(y, SR, m)
    assert p.boundaries == (100 * SR,) and p.track["youtube_id"] == "A" and p.timeline_present


def test_missing_buffer_start_frame_is_yellow_meta_incomplete():
    y, _ = ab()
    p = plan(y, region_s=(120, 150), tracks=[(0, "A"), (100, "B")], bsf=None)
    assert "META_INCOMPLETE" in p.reasons and p.boundaries == (100 * SR,)


def test_absolute_frames_without_buffer_start_frame_drop_the_timeline():
    y, _ = ab()
    m = make_meta(len(y), SR, region_s=(120, 150), tracks=[(0, "A"), (100, "B")], bsf=5_000_000)
    del m["capture_health"]["buffer_start_frame"]
    p = plan_segment(y, SR, m)
    assert {"META_INCOMPLETE", "TIMELINE_MISSING"} <= set(p.reasons)
    assert p.boundaries == () and "TIMELINE_OUT_OF_BUFFER" in p.notes


def test_negative_buffer_start_frame_is_an_error():
    y, _ = ab()
    with pytest.raises(SegmentError):
        plan(y, region_s=(1, 2), bsf=-1)


def test_boundary_exactly_at_in_frame_is_near_not_spanning():
    y, _ = ab()
    p = plan(y, region=(100 * SR, 130 * SR), tracks=[(0, "A"), (100, "B")])
    assert "REGION_SPANS_TRACKS" not in p.reasons and "TRACK_BOUNDARY_NEAR" in p.reasons
    assert secs(p)[0] >= 100.25


@pytest.mark.parametrize(
    ("region", "spans"),
    [
        ((70 * SR, 100 * SR), False),  # boundary at out_frame
        ((70 * SR, 100 * SR + 1), True),  # boundary at out_frame - 1
        ((100 * SR - 1, 130 * SR), True),  # boundary at in_frame + 1
        ((100 * SR + 1, 130 * SR), False),
    ],
)
def test_boundary_strictly_inside_spans(region, spans):
    y, _ = ab()
    p = plan(y, region=region, tracks=[(0, "A"), (100, "B")])
    assert ("REGION_SPANS_TRACKS" in p.reasons) is spans
    assert "TRACK_BOUNDARY_NEAR" in p.reasons


@pytest.mark.parametrize(("edge_s", "near"), [(100.2, True), (100.25, True), (100.3, False), (99.7, False)])
def test_track_boundary_near_within_250ms(edge_s, near):
    y, _ = ab()
    p = plan(y, region_s=(edge_s, 140), tracks=[(0, "A"), (100, "B")])
    assert ("TRACK_BOUNDARY_NEAR" in p.reasons) is near
    assert ("REGION_SPANS_TRACKS" in p.reasons) is (edge_s < 100)


def test_repeated_id_is_not_a_boundary():
    y, _ = ab()
    p = plan(y, region_s=(40, 60), tracks=[(0, "A"), (50, "A"), (100, "B"), (120, "B")])
    assert p.boundaries == (100 * SR,) and "REGION_SPANS_TRACKS" not in p.reasons


def test_a_b_a_gives_two_boundaries():
    y, _ = make_buffer([("A", 60, "tone:220"), ("B", 60, "tone:330"), ("A2", 60, "tone:220")], SR)
    p = plan(mono(y), region_s=(70, 110), tracks=[(0, "A"), (60, "B"), (120, "A")])
    assert p.boundaries == (60 * SR, 120 * SR)
    s, e = secs(p)
    assert s >= 60.25 and e <= 119.75 and p.bounded_by == ("track", "track")


def test_three_tracks_short_middle_one():
    y, _ = make_buffer([("A", 70, "tone:220"), ("B", 40, "tone:330"), ("C", 70, "tone:440")], SR)
    p = plan(mono(y), region_s=(80, 100), tracks=[(0, "A"), (70, "B"), (110, "C")])
    assert secs(p) == (70.25, 109.75) and p.bounded_by == ("track", "track")


def test_region_covering_three_tracks():
    y, _ = make_buffer([("A", 70, "tone:220"), ("B", 40, "tone:330"), ("C", 70, "tone:440")], SR)
    p = plan(mono(y), region_s=(60, 150), tracks=[(0, "A"), (70, "B"), (110, "C")])
    assert "REGION_SPANS_TRACKS" in p.reasons and secs(p)[0] >= 110.25  # C has 40 s of the region


def test_unsorted_duplicates_and_reserved_kinds():
    y, _ = ab()
    m = make_meta(len(y), SR, region_s=(120, 150), tracks=[(100, "B"), (0, "A"), (100, "B")])
    m["timeline"].append({"frame": 140 * SR, "kind": "seek"})
    p = plan_segment(y, SR, m)
    assert p.boundaries == (100 * SR,) and "TIMELINE_KINDS_IGNORED" in p.notes
    assert "REGION_SPANS_TRACKS" not in p.reasons


def test_first_event_after_frame_zero_is_a_boundary():
    y, _ = ab()
    p = plan(y, region_s=(90, 110), tracks=[(100, "B")])
    assert p.boundaries == (100 * SR,) and "REGION_SPANS_TRACKS" in p.reasons


def test_mark_latency_is_not_applied_again():
    y, _ = ab()
    p = plan(y, region=(960_000, 1_200_000), tracks=[(0, "A"), (100, "B")], mark_latency_ms=120.0)
    assert p.region == (960_000, 1_200_000)


@pytest.mark.parametrize("sr", [44100, 96000])
def test_boundary_seconds_independent_of_rate(sr):
    y, _ = ab(sr, 30, 30)
    p = plan(y, sr, region_s=(35, 50), tracks=[(0, "A"), (30, "B")])
    assert p.boundaries == (30 * sr,) and secs(p)[0] == pytest.approx(30.25)


# ---------------------------------------------------------------- timeline missing


def test_empty_timeline_is_timeline_missing():
    y, _ = ab()
    p = plan(y, region_s=(120, 150))
    assert "TIMELINE_MISSING" in p.reasons and p.level == "yellow"
    assert p.health(make_meta(len(y), SR, region_s=(1, 2)))["timeline_present"] is False
    assert "TIMELINE_MISSING" not in p.caller_reasons()  # F5 derives it from health


def test_single_identified_entry_is_present():
    y, _ = ab()
    assert "TIMELINE_MISSING" not in plan(y, region_s=(120, 150), tracks=[(0, "A")]).reasons


def test_single_null_entry_is_missing():
    y, _ = ab()
    p = plan(y, region_s=(120, 150), tracks=[(0, None)])
    assert "TIMELINE_MISSING" in p.reasons


def test_reserved_kinds_only_is_missing():
    y, _ = ab()
    m = make_meta(len(y), SR, region_s=(120, 150))
    m["timeline"] = [{"frame": 0, "kind": "pause"}, {"frame": 10, "kind": "seek"}]
    assert "TIMELINE_MISSING" in plan_segment(y, SR, m).reasons


def test_two_songs_without_timeline_or_silence_is_only_yellow():
    """T05 residual risk (F21): with no timeline and no gap F7 cannot see the change."""
    y, _ = ab()
    p = plan(y, region_s=(90, 110))
    assert p.reasons == ("TIMELINE_MISSING",)


# ---------------------------------------------------------------- silence


def test_silence_split():
    y, _ = make_buffer([("A", 60, "tone:220"), ("gap", 2.0, "silence"), ("B", 60, "tone:330")], SR)
    p = plan(mono(y), region_s=(80, 100), tracks=[(0, "A")])
    assert secs(p) == (62.0, 122.0) and p.bounded_by == ("silence", "end")
    assert p.run == (62 * SR, 122 * SR)


@pytest.mark.parametrize(("gap", "split"), [(1.45, False), (1.5, True), (1.55, True)])
def test_silence_min_length_inclusive(gap, split):
    y, _ = make_buffer([("A", 60, "tone:220"), ("gap", gap, "silence"), ("B", 60, "tone:330")], SR)
    runs = silence_runs(mono(y), SR)
    assert bool(runs) is split


@pytest.mark.parametrize(("db", "silent"), [(-51.0, True), (-49.0, False), (-45.0, False)])
def test_silence_level_threshold(db, silent):
    y, _ = make_buffer([("A", 10, "tone:220"), ("q", 3.0, f"level:{db}"), ("B", 10, "tone:330")], SR)
    assert bool(silence_runs(mono(y), SR)) is silent


def test_dithered_s24_silence_is_silent():
    y, _ = make_buffer([("A", 10, "tone:220"), ("gap", 3, "silence"), ("B", 10, "tone:330")], SR)
    lsb = 1 / (1 << 23)
    y = y + np.random.default_rng(1).choice([-lsb, 0, lsb], len(y))
    assert silence_runs(mono(y), SR) == [(10 * SR, 13 * SR)]


def test_leading_and_trailing_silence():
    y, _ = make_buffer([("s0", 5, "silence"), ("A", 50, "tone:220"), ("s1", 5, "silence")], SR)
    p = plan(mono(y), region_s=(20, 40), tracks=[(0, "A")])
    assert secs(p) == (5.0, 55.0) and p.bounded_by == ("silence", "silence")
    assert p.active_s == pytest.approx(50.0, abs=0.05)
    assert "REGION_HAS_GAP" not in p.reasons


def test_silent_partial_tail_extends_run_to_end():
    y, _ = make_buffer([("A", 20, "tone:220"), ("s", 2.03, "silence")], SR)
    assert silence_runs(mono(y), SR) == [(20 * SR, len(y))]


def test_region_straddling_a_gap_is_region_has_gap():
    y, _ = make_buffer([("A", 60, "tone:220"), ("gap", 2.0, "silence"), ("B", 60, "tone:330")], SR)
    p = plan(mono(y), region_s=(50, 90), tracks=[(0, "A")])
    assert "REGION_HAS_GAP" in p.reasons and p.level == "yellow"
    assert secs(p)[0] >= 62.0  # B has 28 s of the region vs A's 10 s


def test_gap_with_a_track_change_is_spans_not_gap():
    y, _ = make_buffer([("A", 60, "tone:220"), ("gap", 2.0, "silence"), ("B", 60, "tone:330")], SR)
    p = plan(mono(y), region_s=(50, 90), tracks=[(0, "A"), (61, "B")])
    assert "REGION_SPANS_TRACKS" in p.reasons and "REGION_HAS_GAP" not in p.reasons


def test_region_starting_in_a_gap_is_not_a_gap():
    y, _ = make_buffer([("A", 60, "tone:220"), ("gap", 2.0, "silence"), ("B", 60, "tone:330")], SR)
    p = plan(mono(y), region_s=(61, 90), tracks=[(0, "A")])
    assert "REGION_HAS_GAP" not in p.reasons and secs(p)[0] == 62.0


def test_region_inside_silence_is_silent_input():
    y, _ = make_buffer([("A", 30, "tone:220"), ("gap", 20, "silence"), ("B", 30, "tone:330")], SR)
    p = plan(mono(y), region_s=(35, 45), tracks=[(0, "A")], peak=0.0)
    assert p.segment == p.region and "REGION_OUTSIDE_RUNS" in p.notes
    assert {"SILENT_INPUT", "SILENT_CAPTURE"} <= set(p.reasons) and p.skip_analysis


def test_multiple_silences_pick_the_run_of_the_region():
    pieces = [
        ("A", 30, "tone:220"),
        ("g1", 2, "silence"),
        ("B", 30, "tone:330"),
        ("g2", 2, "silence"),
        ("C", 30, "tone:440"),
    ]
    y, spans = make_buffer(pieces, SR)
    p = plan(mono(y), region_s=(40, 50), tracks=[(0, "A")])
    assert p.run == spans["B"] and p.segment == spans["B"]


def test_one_silent_channel_uses_the_f4_mono_mix():
    y, _ = make_buffer([("A", 10, "level:-46")], SR)
    st = np.stack([y, np.zeros_like(y)], axis=1)  # mono mix is -52 dBFS: silent by F4's definition too
    m = mono(st)
    assert silence_runs(m, SR) and io.active_seconds(m, SR) == 0.0


# ---------------------------------------------------------------- window


def long_tone(sec=180.0):
    y, _ = make_buffer([("A", sec, "tone:220")], SR)
    return mono(y)


@pytest.mark.parametrize(
    ("region", "want", "bounded"),
    [
        ((80, 100), (30, 150), ("max", "max")),
        ((5, 15), (0, 120), ("start", "max")),
        ((170, 180), (60, 180), ("max", "end")),
        ((20, 170), (35, 155), ("max", "max")),  # region longer than max_s: 120 s around its centre
    ],
)
def test_window(region, want, bounded):
    p = plan(long_tone(), region_s=region, tracks=[(0, "A")])
    assert secs(p) == want and p.bounded_by == bounded
    assert p.region == (region[0] * SR, region[1] * SR)  # the clip is still the full region


def test_run_shorter_than_max_is_the_whole_run():
    y, spans = make_buffer([("A", 50, "tone:220"), ("g", 2, "silence"), ("B", 70, "tone:330")], SR)
    p = plan(mono(y), region_s=(60, 70), tracks=[(0, "A")])
    assert p.segment == spans["B"]


def test_max_s_param_honoured_and_validated():
    p = plan_segment(long_tone(), SR, make_meta(180 * SR, SR, region_s=(80, 100)), SegmentParams(max_s=60))
    assert secs(p) == (60, 120)
    for bad in (0, -1, float("nan")):
        with pytest.raises(ValueError):
            SegmentParams(max_s=bad)


def test_odd_frame_region_centre_is_integer():
    p = plan(long_tone(), region=(100_001, 200_002), tracks=[(0, "A")])
    assert all(isinstance(v, int) for v in p.segment)


# ---------------------------------------------------------------- active_s


def test_active_s_counts_the_segment_with_the_f4_helper():
    y, _ = make_buffer([("A", 29.9, "tone:220"), ("q", 30.1, "level:-60")], SR)
    p = plan(mono(y), region_s=(10, 20), tracks=[(0, "A")])
    a, b = p.segment
    assert p.active_s == io.active_seconds(mono(y)[a:b], SR)
    assert p.active_s == pytest.approx(29.9, abs=0.05)


@pytest.mark.parametrize(("active", "silent"), [(0.95, True), (1.0, False)])
def test_silent_input_threshold(active, silent):
    y, _ = make_buffer([("q", 10, "level:-60"), ("A", active, "tone:220"), ("q2", 10, "level:-60")], SR)
    p = plan(mono(y), region_s=(8, 13), tracks=[(0, "A")])
    assert ("SILENT_INPUT" in p.reasons) is silent


# ---------------------------------------------------------------- peak, clamp, short clip


def test_peak_recomputed_from_samples_wins():
    y, _ = ab()
    p = plan(y, region_s=(120, 150), tracks=[(0, "A")], peak=0.0)  # meta says silent, samples are not
    assert "SILENT_CAPTURE" not in p.reasons and "PEAK_MISMATCH" in p.notes


def test_region_silent_rest_loud_is_silent_capture():
    y, _ = make_buffer([("A", 60, "tone:220"), ("z", 10, "silence"), ("B", 60, "tone:330")], SR)
    p = plan(mono(y), region_s=(62, 68), tracks=[(0, "A")], peak=0.3)
    assert "SILENT_CAPTURE" in p.reasons and "PEAK_MISMATCH" in p.notes and p.skip_analysis


def test_region_peak_argument_overrides_mono_mix():
    y, _ = ab()
    p = plan_segment(y, SR, make_meta(len(y), SR, region_s=(120, 150), tracks=[(0, "A")]), region_peak=0.0)
    assert "SILENT_CAPTURE" in p.reasons


def test_tiny_nonzero_peak_is_not_silent_capture():
    y = np.zeros(60 * SR, dtype=np.float32)
    y[100] = 1 / (1 << 23)
    p = plan(y, region_s=(0, 30), tracks=[(0, "A")], peak=1e-7)
    assert "SILENT_CAPTURE" not in p.reasons and "SILENT_INPUT" in p.reasons


def test_tab_muted_has_no_effect():
    y, _ = ab()
    assert plan(y, region_s=(120, 150), tracks=[(0, "A")], tab_muted=True).reasons == ()


def test_clamped_start_is_yellow():
    y, _ = ab()
    p = plan(y, region_s=(0, 30), tracks=[(0, "A")], clamped_start=True)
    assert p.reasons == ("REGION_CLAMPED",) and p.level == "yellow"
    assert "REGION_CLAMPED" in p.caller_reasons()


@pytest.mark.parametrize(("dur", "short"), [(0.000125, True), (0.3, True), (0.999, True), (1.0, False)])
def test_clip_too_short(dur, short):
    y, _ = ab()
    p = plan(y, region=(120 * SR, 120 * SR + int(round(dur * SR))), tracks=[(0, "A")])
    assert ("CLIP_TOO_SHORT" in p.reasons) is short
    assert p.clip_len_s == pytest.approx(dur, abs=1 / SR)
    if short:
        assert p.level == "red" and p.skip_analysis


def test_dropouts_and_rate_forwarded_to_health():
    y, _ = ab()
    m = make_meta(len(y), SR, region_s=(120, 150), tracks=[(0, "A")], dropped_quanta=3, playback_rate=1.25)
    p = plan_segment(y, SR, m)
    assert p.health(m) == {
        "dropped_quanta": 3,
        "playback_rate": 1.25,
        "timeline_present": True,
        "region_spans_tracks": False,
    }


# ---------------------------------------------------------------- errors and outputs


@pytest.mark.parametrize("region", [(0, 0), (10, 5), (-1, 10), (0, 180 * SR + 1), (0.5, 10), (True, 10)])
def test_bad_region_raises_never_clamps(region):
    y, _ = ab()
    m = make_meta(len(y), SR, region=(0, 1))
    m["region"].update(in_frame=region[0], out_frame=region[1])
    with pytest.raises(SegmentError):
        plan_segment(y, SR, m)


@pytest.mark.parametrize(("key", "val"), [("frames", 5), ("sample_rate", 44100)])
def test_meta_audio_mismatch_raises(key, val):
    y, _ = ab()
    m = make_meta(len(y), SR, region_s=(1, 2))
    m["audio"][key] = val
    with pytest.raises(SegmentError):
        plan_segment(y, SR, m)


def test_result_segment_validates_and_offsets():
    y, _ = ab()
    p = plan(y, region_s=(120, 150), tracks=[(0, "A"), (100, "B")])
    seg = p.result_segment()
    sub = contracts.validator("result", 1).schema["properties"]["segment"]
    import jsonschema

    jsonschema.validate(seg, sub)
    assert seg == {
        "start_s": 100.25,
        "end_s": 180.0,
        "active_s": seg["active_s"],
        "bounded_by": ["track", "end"],
    }
    assert p.clip_offset_s == pytest.approx(120 - 100.25)
    assert set(p.reasons) <= CODES


def test_deterministic():
    y, _ = ab()
    ps = {repr(plan(y, region_s=(90, 115), tracks=[(0, "A"), (100, "B")])) for _ in range(5)}
    assert len(ps) == 1


# ---------------------------------------------------------------- metadata


def _with_samplette(m, yt):
    m["samplette"] = {
        "page_url": "x",
        "scraper_version": 1,
        "warnings": [],
        "youtube_id": yt,
        "tempo": 87.0,
        "key": "D minor",
    }
    return m


def test_metadata_used_only_for_the_runs_track():
    y, _ = ab()
    m = _with_samplette(make_meta(len(y), SR, region_s=(120, 150), tracks=[(0, "A"), (100, "B")]), "B")
    assert metadata_for_run(m, plan_segment(y, SR, m)) == (87.0, "D minor", None)
    m = _with_samplette(make_meta(len(y), SR, region_s=(80, 105), tracks=[(0, "A"), (100, "B")]), "B")
    assert metadata_for_run(m, plan_segment(y, SR, m)) == (None, None, "META_OTHER_TRACK")
    m = _with_samplette(make_meta(len(y), SR, region_s=(120, 150)), "B")
    assert metadata_for_run(m, plan_segment(y, SR, m)) == (None, None, "META_TRACK_UNKNOWN")


# ---------------------------------------------------------------- review R1 fixes (M1, M2)


def gap_buffer():
    y, _ = make_buffer([("A", 60, "tone:220"), ("gap", 40, "silence"), ("B", 80, "tone:330")], SR)
    return mono(y)


def test_m1_region_almost_all_silence_is_red():
    p = plan(gap_buffer(), region_s=(59.9, 90), tracks=[(0, "A")])  # 0.1 s music + 29.9 s silence
    assert "CLIP_TOO_SHORT" in p.reasons and p.level == "red" and p.skip_analysis
    assert p.region_active_s == pytest.approx(0.1, abs=0.05)


def test_m1_region_silence_then_a_little_of_b_is_red():
    p = plan(gap_buffer(), region_s=(70, 100.2), tracks=[(0, "A")])
    assert "CLIP_TOO_SHORT" in p.reasons and p.level == "red"


@pytest.mark.parametrize(
    ("region", "gap"),
    [((58, 75), True), ((55, 61.5), True), ((55, 60.9), False), ((99, 130), False), ((98.5, 130), True)],
)
def test_m1_leading_or_trailing_silence_over_1s_is_gap(region, gap):
    p = plan(gap_buffer(), region_s=region, tracks=[(0, "A")])
    assert ("REGION_HAS_GAP" in p.reasons) is gap
    assert "CLIP_TOO_SHORT" not in p.reasons


def test_m1_under_half_active_is_gap():
    y, _ = make_buffer(
        [
            ("A", 10, "tone:220"),
            ("q", 0.9, "silence"),
            ("B", 1.0, "tone:220"),
            ("q2", 0.9, "silence"),
            ("C", 10, "tone:220"),
        ],
        SR,
    )
    p = plan(mono(y), region=(int(10.0 * SR), int(12.8 * SR)), tracks=[(0, "A")])
    assert p.reasons == ("REGION_HAS_GAP",)  # 1.0 of 2.8 s active (36 %), edges 0.9 s each
    y2, _ = make_buffer([("A", 10, "level:-60"), ("B", 1.2, "tone:220"), ("C", 10, "level:-60")], SR)
    p2 = plan(mono(y2), region=(int(9.5 * SR), int(11.9 * SR)), tracks=[(0, "A")])
    assert p2.reasons == ()  # 1.2 of 2.4 s active, edges 0.5 / 0.7 s: exactly 50 % is not under half


@pytest.mark.parametrize(
    ("meta_pk", "noted"), [(0.71, True), (0.19, False), (0.21, True), (0.05, True), (0.1, False)]
)
def test_m2_peak_mismatch_over_6db(meta_pk, noted):
    y, _ = ab()  # tone peak 0.1
    p = plan(y, region_s=(120, 150), tracks=[(0, "A")], peak=meta_pk)
    assert ("PEAK_MISMATCH" in p.notes) is noted
    assert p.reasons == ()  # a note, never a level change


def test_m1_prepare_validates_before_cutting(tmp_path):
    y, _ = make_buffer([("A", 5, "tone:220")], 8000, 2)
    src = write_wav(tmp_path / "b.wav", y, 8000)
    for key, val in (("sample_rate", 44100), ("frames", 3), ("channels", 1)):
        meta = make_meta(len(y), 8000, (1, 2), channels=2)
        meta["audio"][key] = val
        with pytest.raises(SegmentError):
            prepare(src, meta, tmp_path / "clip.wav")
        assert not (tmp_path / "clip.wav").exists()
