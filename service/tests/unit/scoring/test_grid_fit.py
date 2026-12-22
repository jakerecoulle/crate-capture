"""M1 grid fit + BPM-only (charter 2026-12-22 MVP pivot).

- A BPM-green clip is cropped to whole bars from the first downbeat: looped, start 0, end bars x bpb.
- R1: a non-green BPM is never cropped (looping off, the full file); a bar count never overruns the audio.
- ``key_enabled=False``: key never changes the clip level, the name or the payload reasons.
"""

from __future__ import annotations

import math

import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st
from scoring_build import TH, run, sig
from test_properties import signals

from crate_capture import contracts, events
from crate_capture.scoring import ScoreContext, failure_result
from crate_capture.scoring.warp import grid_fit, pow2_floor

SETTINGS = settings(max_examples=400, deadline=None, suppress_health_check=[HealthCheck.too_slow])
MS = 0.001


def _beat_to_s(markers: list[dict], beat: float) -> float:
    """Sample time of a beat along the piecewise-linear warp (extrapolated past either end)."""
    for a, b in zip(markers, markers[1:], strict=False):
        if beat <= b["beat_time"] or b is markers[-1]:
            k = (b["sample_time"] - a["sample_time"]) / (b["beat_time"] - a["beat_time"])
            return a["sample_time"] + (beat - a["beat_time"]) * k
    raise AssertionError("unreachable")


# --- grid_fit -------------------------------------------------------------------------------------------


POW2 = [(1, 1), (2, 2), (3, 2), (4, 4), (7, 4), (8, 8), (15, 8), (16, 16), (40, 32)]


@pytest.mark.parametrize(("k", "want"), POW2)
def test_pow2_floor(k, want):
    assert pow2_floor(k) == want


@pytest.mark.parametrize(
    ("bpm", "anchor", "length", "bpb", "bars"),
    [
        (120.0, 0.412, 40.0, 4, 16),  # 19.79 bars fit -> 16
        (120.0, 0.0, 16.0, 4, 8),  # exactly 8 bars (float slack)
        (120.0, 0.0, 15.999, 4, 4),  # 7.99 bars -> 4
        (90.0, 0.25, 30.0, 4, 8),  # 11.16 -> 8
        (174.0, 0.1, 30.0, 4, 16),  # 21.7 -> 16
        (120.0, 0.5, 30.0, 3, 16),  # 3/4: 1.5 s bars, 19.67 -> 16
        (120.0, 0.0, 2.5, 4, 1),
    ],
)
def test_grid_fit_bars(bpm, anchor, length, bpb, bars):
    f = grid_fit(warp_bpm=bpm, anchor_s=anchor, clip_len_s=length, beats_per_bar=bpb)
    assert f is not None and f.bars == bars and f.beats_per_bar == bpb
    assert f.end_beat == bars * bpb
    assert f.end_s == pytest.approx(anchor + bars * bpb * 60 / bpm, abs=1e-9)
    assert f.end_s <= length


def test_grid_fit_no_pow2_uses_every_whole_bar():
    f = grid_fit(warp_bpm=120.0, anchor_s=0.412, clip_len_s=40.0, beats_per_bar=4, prefer_pow2=False)
    assert f is not None and f.bars == 19


def test_grid_fit_none_when_less_than_one_bar():
    assert grid_fit(warp_bpm=120.0, anchor_s=0.5, clip_len_s=2.4, beats_per_bar=4) is None
    assert grid_fit(warp_bpm=0.0, anchor_s=0.0, clip_len_s=10, beats_per_bar=4) is None


@SETTINGS
@given(
    bpm=st.floats(40, 240),
    anchor=st.floats(0, 5),
    extra=st.floats(0, 200),
    bpb=st.sampled_from([3, 4]),
    pow2=st.booleans(),
)
def test_m1_bar_count_never_wrong(bpm, anchor, extra, bpb, pow2):
    """R1 path: the bar count is whole, fits in the audio, and is the largest allowed count that fits."""
    length = anchor + extra
    f = grid_fit(warp_bpm=bpm, anchor_s=anchor, clip_len_s=length, beats_per_bar=bpb, prefer_pow2=pow2)
    bar = bpb * 60 / bpm
    kmax = math.floor((extra + 1e-6) / bar)
    if kmax < 1:
        assert f is None
        return
    assert f is not None
    assert isinstance(f.bars, int) and f.bars >= 1
    assert f.bars * bar <= extra + 1e-6  # never past the audio
    assert f.end_s <= length
    if pow2:
        assert f.bars & (f.bars - 1) == 0  # a power of two
        assert 2 * f.bars > kmax  # and the largest one that fits
    else:
        assert f.bars == kmax


# --- score(): crop on a green BPM ----------------------------------------------------------------------


def test_green_bpm_is_cropped_looped_from_the_downbeat():
    r = run(sig(), clip_len_s=40.0)
    assert r["bpm"]["level"] == "green"
    w = r["warp"]
    reg = w["region"]
    assert reg["looping"] is True and reg["cropped"] is True
    assert reg["start_beat"] == 0.0 and reg["beats_per_bar"] == 4
    bpm = r["bpm"]["warp_bpm"]
    kmax = math.floor((40.0 - 0.412) / (4 * 60 / bpm))
    assert reg["bars"] == 16 and kmax == 19
    assert reg["end_beat"] == 64.0
    mk = w["markers"]
    assert len(mk) == 3  # downbeat, loop end, clip end (>= 2: S2)
    assert mk[0] == {"beat_time": 0.0, "sample_time": 0.412}
    assert mk[1]["beat_time"] == 64.0
    assert abs(mk[1]["sample_time"] - (0.412 + 64 * 60 / bpm)) < MS
    assert mk[-1]["sample_time"] == 40.0
    # every bar line falls on the measured grid (the downbeat + n bars)
    for n in range(reg["bars"] + 1):
        assert abs(_beat_to_s(mk, 4 * n) - (0.412 + n * 4 * 60 / bpm)) < MS


def test_three_four_uses_downbeat_beats_per_bar():
    r = run(sig(downbeat__spacing_mode=3, downbeat__beats_per_bar=3), clip_len_s=40.0)
    assert r["downbeat"]["level"] == "green"
    assert r["warp"]["region"]["beats_per_bar"] == 3
    assert r["warp"]["region"]["end_beat"] == r["warp"]["region"]["bars"] * 3


def test_downbeat_not_green_uses_four_and_the_first_beat():
    # spacing 1: every beat a downbeat -> downbeat yellow, anchor = first beat, bpb 4 (not the signal's 1)
    r = run(sig(downbeat__spacing_mode=1, downbeat__beats_per_bar=1, downbeat__anchor_s=1.0), clip_len_s=40.0)
    assert r["downbeat"]["level"] == "yellow" and r["bpm"]["level"] == "green"
    reg = r["warp"]["region"]
    assert reg["looping"] is True and reg["beats_per_bar"] == 4
    assert r["warp"]["markers"][0]["sample_time"] == 0.412  # first beat, not the downbeat signal
    assert r["display"]["clip_name"].startswith("120 BPM?")


def test_middle_marker_dropped_when_loop_end_is_the_clip_end():
    bpm = 120.01
    length = 0.412 + 16 * 4 * 60 / bpm + 0.001  # 1 ms after bar 16
    r = run(sig(), clip_len_s=length)
    mk = r["warp"]["markers"]
    assert len(mk) == 2
    assert r["warp"]["region"]["end_beat"] == 64.0
    assert abs(_beat_to_s(mk, 64.0) - (0.412 + 64 * 60 / bpm)) < MS


# --- R1: a non-green BPM is never cropped ---------------------------------------------------------------


@pytest.mark.parametrize(
    "changes",
    [
        {"active_s": 25.0},  # AUDIO_SHORT (yellow)
        {"t_es": 240.0},  # EST_OCTAVE (yellow)
        {"c_es": 1.0},  # LOW_BEAT_CONF (yellow)
        {"drift": 0.03},  # TEMPO_DRIFT (yellow)
        {"drift": 0.08},  # DRIFT_SEVERE (red, per-beat markers)
        {"t_es": 80.0},  # EST_DISAGREE (red)
        {"health__playback_rate": 1.25},  # PLAYBACK_RATE (red)
    ],
)
def test_non_green_bpm_is_never_cropped(changes):
    r = run(sig(**changes), clip_len_s=40.0)
    assert r["bpm"]["level"] != "green"
    if r["warp"]["mode"] == "none":
        return
    reg = r["warp"]["region"]
    assert reg["looping"] is False and reg["cropped"] is False
    assert "bars" not in reg
    mk = r["warp"]["markers"]
    assert reg["start_beat"] <= mk[0]["beat_time"]  # nothing before the anchor is cut
    assert abs(_beat_to_s(mk, reg["start_beat"]) - 0.0) < MS  # the start is the file start
    assert reg["end_beat"] == mk[-1]["beat_time"] and mk[-1]["sample_time"] == 40.0  # ... the end its end


@SETTINGS
@given(s=signals(), length=st.floats(0.5, 200))
def test_m1_property_only_green_bpm_loops(s, length):
    """R1 path, any signals: looping <=> BPM green (and a fit); a loop never passes the end of the audio."""
    r = run(s, clip_len_s=length)
    if r["warp"]["mode"] == "none":
        assert "region" not in r["warp"]  # the device turns looping off for an unwarped clip
        return
    reg = r["warp"]["region"]
    if r["bpm"]["level"] != "green":
        assert reg["looping"] is False
    if reg["looping"]:
        mk = r["warp"]["markers"]
        assert r["bpm"]["level"] == "green"
        assert reg["start_beat"] == 0.0 == mk[0]["beat_time"]
        assert reg["end_beat"] == reg["bars"] * reg["beats_per_bar"]
        assert reg["end_beat"] <= mk[-1]["beat_time"] + 1e-6
        assert _beat_to_s(mk, reg["end_beat"]) <= length + 1e-6


def test_crop_off_switch():
    r = run(sig(), clip_len_s=40.0, crop=False)
    assert r["warp"]["region"]["looping"] is False


def test_no_warp_region_is_unlooped():
    r = run(sig(t_bt=None, t_es=None), clip_len_s=40.0)
    assert r["warp"]["mode"] == "none"
    assert r["warp"] == {"mode": "none"}


# --- BPM only (features.key = false) --------------------------------------------------------------------


def test_key_off_name_is_bpm_only_and_key_never_lowers_the_level():
    bad_key = sig(sk1="D minor", es="F major", sk_margin=0.01)  # key red with key on
    on = run(bad_key, clip_len_s=40.0)
    assert on["key"]["level"] == "red" and on["level"] == "red"
    off = run(bad_key, clip_len_s=40.0, key_enabled=False)
    assert off["key"]["enabled"] is False and off["key"]["level"] == "red"  # still computed, kept for later
    assert off["level"] == "green"
    assert off["display"]["clip_name"] == "120 BPM"
    assert off["display"]["color_rgb"] == 0x3DC300
    p = events.insert_payload(off, clip_path="/x/clip.wav", clip_len_s=40.0, result_ref="r")
    assert p["reasons"] == [] and p["level"] == "green"


def test_key_off_non_green_names():
    r = run(sig(t_es=240.0), clip_len_s=40.0, key_enabled=False)
    assert r["display"]["clip_name"] == "120 BPM? (240)"
    r = run(sig(health__region_spans_tracks=True), clip_len_s=40.0, key_enabled=False)
    assert r["display"]["clip_name"] == "120 BPM ? !"
    assert "·" not in r["display"]["clip_name"]


def test_key_on_default_is_unchanged():
    r = run(sig(), clip_len_s=40.0)
    assert r["key"]["enabled"] is True
    assert r["display"]["clip_name"] == "120 BPM · D min"


def test_failure_result_key_off():
    ctx = ScoreContext(clip_len_s=10.0, key_enabled=False)
    r = failure_result("ANALYSIS_FAILED", ctx, TH)
    contracts.validate("result", r)
    assert r["display"]["clip_name"] == "?? BPM !"
    assert r["warp"] == {"mode": "none"}


# --- leader ruling: an octave-only doubt still crops (lower octave, even bars) ---------------------------


def test_octave_only_doubt_is_cropped_on_the_lower_octave_with_even_bars():
    r = run(sig(t_bt=90.0, t_es=90.0), clip_len_s=40.0, octave_crop=True, key_enabled=False)
    assert r["bpm"]["level"] == "yellow" and r["bpm"]["reasons"] == ["OCTAVE_AMBIGUOUS"]
    assert r["level"] == "yellow"
    assert r["display"]["clip_name"] == "90 BPM (or 180)"
    reg = r["warp"]["region"]
    assert reg["looping"] is True and reg["octave"] == {"low": 90.0, "high": 180.0}
    assert reg["bars"] % 2 == 0 and reg["bars"] == 8  # (40 - 0.412) / 2.667 = 14.8 bars at 90 -> 8
    mk = r["warp"]["markers"]
    assert abs(_beat_to_s(mk, reg["end_beat"]) - (0.412 + 8 * 4 * 60 / 90)) < MS  # bars at the lower tempo


def test_octave_doubt_from_estimators_uses_the_lower_one():
    # BT 85 / ES 170: EST_OCTAVE (+ band) -> low 85, markers rescaled to it whatever the fused value
    r = run(sig(t_bt=170.0, t_es=85.0), clip_len_s=40.0, octave_crop=True, key_enabled=False)
    assert set(r["bpm"]["reasons"]) <= {"EST_OCTAVE", "OCTAVE_AMBIGUOUS", "META_OCTAVE"}
    reg = r["warp"]["region"]
    assert reg["looping"] is True and reg["octave"]["low"] == 85.0 and reg["bars"] % 2 == 0
    mk = r["warp"]["markers"]
    eff = 60 * (mk[-1]["beat_time"] - mk[0]["beat_time"]) / (mk[-1]["sample_time"] - mk[0]["sample_time"])
    assert abs(eff - 85.0) < 0.01
    assert r["display"]["clip_name"].startswith("85 BPM") and "(or 170)" in r["display"]["clip_name"]


def test_octave_doubt_with_one_bar_only_is_not_cropped():
    # an odd single bar is never an octave-safe crop
    r = run(sig(t_bt=90.0, t_es=90.0), clip_len_s=0.412 + 1.5 * 4 * 60 / 90, octave_crop=True)
    assert r["warp"]["region"]["looping"] is False


@pytest.mark.parametrize(
    "changes",
    [
        {"t_bt": 90.0, "t_es": 90.0, "c_es": 1.0},  # octave + LOW_BEAT_CONF
        {"t_bt": 90.0, "t_es": 90.0, "drift": 0.03},  # octave + TEMPO_DRIFT
        {"t_bt": 90.0, "t_es": 90.0, "active_s": 25.0},  # octave + AUDIO_SHORT
        {"t_bt": 120.0, "t_es": 80.0},  # third: EST_DISAGREE (red)
    ],
)
def test_non_octave_doubt_is_not_cropped(changes):
    r = run(sig(**changes), clip_len_s=40.0, octave_crop=True)
    assert r["bpm"]["level"] != "green"
    assert r["warp"]["region"]["looping"] is False
    assert "octave" not in r["warp"]["region"]


@SETTINGS
@given(s=signals(), length=st.floats(0.5, 200))
def test_m1_property_octave_crop_only_on_octave_only_doubt(s, length):
    r = run(s, clip_len_s=length, octave_crop=True, key_enabled=False)
    if r["warp"]["mode"] == "none":
        return
    reg = r["warp"]["region"]
    if reg["looping"]:
        bpm = r["bpm"]
        assert bpm["level"] == "green" or set(bpm["reasons"]) <= {
            "OCTAVE_AMBIGUOUS",
            "EST_OCTAVE",
            "META_OCTAVE",
        }
        if bpm["level"] != "green":
            assert reg["bars"] % 2 == 0 and "octave" in reg
            assert "(or " in r["display"]["clip_name"]
        assert _beat_to_s(r["warp"]["markers"], reg["end_beat"]) <= length + 1e-6


# --- review B1/B2: the octave crop tempo is always the beat grid (x1 / x0.5), never the other estimator ----


@pytest.mark.parametrize("t_es", [83.5, 84.0, 85.0, 86.0, 86.6])
def test_octave_crop_uses_the_grid_half_not_the_other_estimator(t_es):
    """BT 170 (grid), ES a few % off its half: the loop is built on 85 = 170/2, loop end within 5 ms."""
    anchor, length = 0.412, 40.0
    r = run(sig(t_bt=170.0, t_es=t_es), clip_len_s=length, octave_crop=True, key_enabled=False)
    assert r["bpm"]["reasons"] == ["EST_OCTAVE"], r["bpm"]
    reg = r["warp"]["region"]
    assert reg["octave"] == {"low": 85.0, "high": 170.0}
    assert reg["looping"] is True and reg["bars"] % 2 == 0
    mk = r["warp"]["markers"]
    true_end = anchor + reg["bars"] * 4 * 60 / 85.0  # the grid Beat This measured, read at the lower octave
    assert abs(_beat_to_s(mk, reg["end_beat"]) - true_end) <= 0.005
    eff = 60 * (mk[-1]["beat_time"] - mk[0]["beat_time"]) / (mk[-1]["sample_time"] - mk[0]["sample_time"])
    assert abs(eff - 85.0) < 1e-3
    assert r["display"]["clip_name"].startswith("85 BPM") and "(or 170)" in r["display"]["clip_name"]


def test_octave_candidate_more_than_tolerance_off_is_not_cropped():
    # ES 80 vs BT 170: 170/80 = 2.125, more than 2 % off the octave -> not an octave-only doubt, never looped
    r = run(sig(t_bt=170.0, t_es=80.0), clip_len_s=40.0, octave_crop=True, key_enabled=False)
    assert r["warp"]["region"]["looping"] is False


def test_octave_doubt_too_short_to_crop_still_carries_the_octave():
    r = run(sig(t_bt=90.0, t_es=90.0), clip_len_s=0.412 + 1.5 * 4 * 60 / 90, octave_crop=True)
    reg = r["warp"]["region"]
    assert reg["looping"] is False and reg["octave"] == {"low": 90.0, "high": 180.0}


@pytest.mark.parametrize(("bars_after", "looped", "bars"), [(0.9, False, None), (1.0005, True, 1)])
def test_downbeat_near_the_clip_end(bars_after, looped, bars):
    bpm = 120.01
    r = run(sig(), clip_len_s=0.412 + bars_after * 4 * 60 / bpm)
    reg = r["warp"]["region"]
    assert reg["looping"] is looped
    if looped:
        assert reg["bars"] == bars
    else:
        assert (
            reg["start_beat"] >= 0
        )  # uncut: from the file start, renumbered (Live refuses a negative start)
        assert abs(_beat_to_s(r["warp"]["markers"], reg["start_beat"])) < MS


# --- Live run fixes: never a negative start; the track is named like the clip without song info ----------


@pytest.mark.parametrize("changes", [{"active_s": 25.0}, {"t_es": 80.0}, {"drift": 0.08}, {"phase_jumps": 3}])
def test_uncut_region_never_starts_below_zero_and_keeps_bars_on_the_downbeat(changes):
    r = run(sig(**changes), clip_len_s=40.0, octave_crop=True)
    reg, mk = r["warp"]["region"], r["warp"]["markers"]
    assert reg["looping"] is False
    assert reg["start_beat"] >= 0
    assert abs(_beat_to_s(mk, reg["start_beat"])) < MS  # the start is the file start: nothing cut
    assert mk[0]["sample_time"] == 0.412 and mk[0]["beat_time"] % 4 == 0  # the downbeat sits on a bar line
    assert reg["end_beat"] == mk[-1]["beat_time"]


@SETTINGS
@given(s=signals(), length=st.floats(0.5, 200), oc=st.booleans())
def test_m1_property_no_negative_start_ever(s, length, oc):
    r = run(s, clip_len_s=length, octave_crop=oc, key_enabled=False)
    w = r["warp"]
    if w["mode"] == "none":
        return
    reg = w["region"]
    assert reg["start_beat"] >= 0
    assert all(m["beat_time"] >= 0 for m in w["markers"])
    if not reg["looping"]:
        assert abs(_beat_to_s(w["markers"], reg["start_beat"])) < MS or reg["start_beat"] == 0


def test_track_named_like_the_clip_without_reliable_song_info():
    from crate_capture.scoring import TrackInfo

    r = run(
        sig(t_es=240.0),
        clip_len_s=40.0,
        key_enabled=False,
        track_from_clip=True,
        track=TrackInfo(artist="Artist", title="Song"),
    )
    assert r["display"]["track_name"] == r["display"]["clip_name"] == "120 BPM? (240)"
    r = run(
        sig(),
        clip_len_s=40.0,
        key_enabled=False,
        track_from_clip=True,
        track=TrackInfo(artist="Daft Punk", title="Da Funk", confirmed=True),
    )
    assert r["display"]["track_name"] == "Daft Punk – Da Funk"
    ctx = ScoreContext(clip_len_s=10.0, key_enabled=False, track_from_clip=True)
    assert failure_result("ANALYSIS_FAILED", ctx, TH)["display"]["track_name"] == "?? BPM !"
