"""Warp markers (F5-W*). Live 12.4.16 rule: the last marker sits at the END of clip.wav (Live plays audio
after the last marker at its own guessed tempo); the first marker stays at the first downbeat."""

from __future__ import annotations

import json

import pytest
from hypothesis import given
from hypothesis import strategies as st
from scoring_build import run, sig

from crate_capture.scoring.warp import grid_markers, per_beat_markers, warp_for

MS = 1e-3


def tempo(markers):
    a, b = markers[0], markers[-1]
    return (b["beat_time"] - a["beat_time"]) / (b["sample_time"] - a["sample_time"]) * 60


def test_w01_s2_fixture_120bpm_lead_0_25():
    m = grid_markers(a=120.0, m=1.0, anchor_s=0.25, clip_len_s=16.75)
    assert m[0] == {"beat_time": 0.0, "sample_time": 0.25}
    assert m[1]["sample_time"] == 16.75
    assert m[1]["beat_time"] == pytest.approx(33.0)  # 16.5 s at 0.5 s/beat


def test_w02_s2_fixture_93bpm_lead_0_5():
    m = grid_markers(a=93.0, m=1.0, anchor_s=0.5, clip_len_s=21.645)
    assert m[1]["sample_time"] == pytest.approx(21.645, abs=MS)
    # beat position of the clip end, predicted at the measured tempo, within 1 ms of audio time
    assert m[1]["beat_time"] * 60 / 93.0 == pytest.approx(21.145, abs=MS)


@pytest.mark.parametrize("m_factor", [0.5, 1.0, 2.0])
def test_w04_octave_factor_scales_beats(m_factor):
    m = grid_markers(a=87.0, m=m_factor, anchor_s=0.4, clip_len_s=20.0)
    assert tempo(m) == pytest.approx(87.0 * m_factor, rel=1e-6)


@given(
    a=st.floats(70, 190),
    m=st.sampled_from([0.5, 1.0, 2.0]),
    anchor=st.floats(0, 2),
    length=st.floats(2.5, 180),
)
def test_w03_w13_tail_rule_and_tempo_invariant(a, m, anchor, length):
    """Last marker exactly at the clip end (no audio after it); first at the anchor; >= 2 markers, strictly
    increasing in both coordinates; effective tempo == m*A (the name tempo) within 0.1 %."""
    w = warp_for(a=a, m=m, anchor_s=anchor, clip_len_s=length)
    mk = w["markers"]
    assert len(mk) >= 2
    assert mk[0] == {"beat_time": 0.0, "sample_time": round(anchor, 6)}
    assert mk[-1]["sample_time"] == pytest.approx(length, abs=1e-6)
    for x, y in zip(mk, mk[1:], strict=False):
        assert y["beat_time"] > x["beat_time"] and y["sample_time"] > x["sample_time"]
    assert tempo(mk) == pytest.approx(m * a, rel=1e-3)


def test_tail_rule_on_scored_results():
    """Leader rule (Live 12.4.16): for real scored results the final marker is at the end of clip.wav."""
    for changes in ({}, {"t_meta": 174.0}, {"downbeat__spacing_mode": 1}, {"drift": 0.08}):
        r = run(sig(**changes), clip_len_s=19.37)
        mk = r["warp"]["markers"]
        assert len(mk) >= 2
        assert mk[-1]["sample_time"] == pytest.approx(19.37, abs=1e-6), changes
        assert mk[0]["sample_time"] == r["downbeat"]["anchor_s"]


def test_w06_short_clip_less_than_one_bar():
    m = grid_markers(a=120.0, m=1.0, anchor_s=0.25, clip_len_s=1.0)
    assert m[1] == {"beat_time": 1.5, "sample_time": 1.0}


def test_w09_anchor_from_downbeat_when_green():
    r = run(sig())
    assert r["warp"]["markers"][0]["sample_time"] == 0.412


def test_w10_anchor_not_clamped():
    m = grid_markers(a=100.0, m=1.0, anchor_s=0.75, clip_len_s=10.0)
    assert m[0]["sample_time"] == 0.75


def test_w12_drift_severe_one_marker_per_beat_plus_tail():
    beats = [0.5 + 0.5 * i for i in range(10)]  # last beat 5.0
    m = per_beat_markers(a=120.0, m=1.0, anchor_s=0.5, beats=beats, clip_len_s=5.2)
    assert [x["beat_time"] for x in m[:10]] == list(range(10))
    assert m[-1] == {"beat_time": pytest.approx(9.4), "sample_time": 5.2}
    assert len(m) == 11


def test_w12_drift_severe_in_score():
    r = run(sig(drift=0.08), clip_len_s=30.0)
    assert "DRIFT_SEVERE" in r["bpm"]["reasons"]
    assert len(r["warp"]["markers"]) > 10


def test_w14_clip_mode_region_only():
    r = run(sig())
    assert r["warp"]["clip_mode"] == "region"


@pytest.mark.parametrize(
    "kw",
    [
        {"a": None, "m": 1.0, "anchor_s": 0.0},
        {"a": 100.0, "m": None, "anchor_s": 0.0},
        {"a": 100.0, "m": 1.0, "anchor_s": None},
        {"a": 100.0, "m": 1.0, "anchor_s": 10.0},  # anchor at the clip end: no room for a warp
    ],
)
def test_w15_no_warp(kw):
    assert warp_for(clip_len_s=10.0, **kw) == {"mode": "none"}


def test_w17_json_round_trip():
    m = grid_markers(a=93.0, m=1.0, anchor_s=0.5, clip_len_s=21.645)
    assert json.loads(json.dumps(m)) == m
    assert all(round(x["sample_time"], 6) == x["sample_time"] for x in m)


# ---------------- B1: no warp is never green (leader ruling) ----------------
@pytest.mark.parametrize(
    "changes,clip_len",
    [
        ({}, 0.3),  # one-shot shorter than the first downbeat (0.412 s)
        ({"downbeat__anchor_s": 4.0}, 4.0),  # anchor exactly at the clip end
        ({}, 0.0),  # zero length
        ({}, -1.0),  # nonsense length
        ({}, float("nan")),
    ],
    ids=["one-shot", "anchor-at-end", "length-0", "negative", "nan-length"],
)
def test_b1_no_warp_is_red_and_flagged(changes, clip_len):
    r = run(sig(**changes), clip_len_s=clip_len)
    assert r["warp"] == {"mode": "none"}
    assert r["level"] == "red" and "WARP_UNAVAILABLE" in r["bpm"]["reasons"]
    assert r["display"]["clip_name"].startswith("120 BPM?")


def test_b1_short_one_shot_with_a_beat_inside_still_warps():
    """A 1.5 s one-shot whose downbeat is inside the clip keeps markers (and the tail rule)."""
    r = run(sig(), clip_len_s=1.5)
    assert r["warp"]["mode"] == "markers" and r["warp"]["markers"][-1]["sample_time"] == 1.5
