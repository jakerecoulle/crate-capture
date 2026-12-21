"""Naming (F5-N*), audit and calibrating (F5-A*), relations and key parsing (F5-B*)."""

from __future__ import annotations

import uuid

import pytest
from scoring_build import CAPTURE_ID_AUDIT, CAPTURE_ID_NO_AUDIT, TH, run, sig

from crate_capture.scoring import TrackInfo
from crate_capture.scoring.agree import bpm_rel, key_rel, meta_agrees
from crate_capture.scoring.audit import audit_bucket, is_audit
from crate_capture.scoring.keys import TONICS, Key, parse_key
from crate_capture.scoring.naming import fmt_bpm, track_name

# ---------------- naming ----------------


def test_n01_green():
    r = run(sig(t_bt=120.0, t_es=120.0))
    assert r["display"]["clip_name"] == "120 BPM · D min"


def test_n02_n04_non_green_with_runner_ups():
    r = run(sig(t_bt=85.0, t_es=170.0, sk1="D minor", es="F major"))
    assert r["display"]["clip_name"] == "85 BPM? (170) · D min / F maj?"


def test_n03_non_green_bpm_without_runner_up():
    r = run(sig(t_bt=120.0, t_es=120.0, drift=0.03))
    assert r["display"]["clip_name"] == "120 BPM? · D min"


def test_n05_downbeat_only():
    r = run(sig(t_bt=120.0, t_es=120.0, downbeat__n=1))
    assert r["display"]["clip_name"] == "120 BPM? · D min"


def test_n06_no_values():
    r = run(sig(t_bt=None, t_es=None, sk1=None, es=None))
    assert r["display"]["clip_name"] == "?? BPM · ?? key"


def test_n07_system_red_bang():
    r = run(sig(t_bt=120.0, t_es=120.0, health__region_spans_tracks=True))
    assert r["display"]["clip_name"] == "120 BPM · D min ? !"


def test_n08_non_green_without_question_mark_gets_one():
    r = run(sig(t_bt=120.0, t_es=120.0, health__dropped_quanta=3))
    assert r["level"] == "yellow"
    assert r["display"]["clip_name"] == "120 BPM · D min ?"


@pytest.mark.parametrize(
    "x,s",
    [(85.04, "85"), (85.05, "85"), (85.06, "85.1"), (173.96, "174"), (87.0049, "87"), (85.94, "85.9")],
)
def test_n09_rounding(x, s):
    assert fmt_bpm(x, TH.naming.round_tol) == s


@pytest.mark.parametrize(
    "bt,es,name",
    [
        (85.715, 85.7, "85.7 BPM? (171.4) · D min"),  # 171.43 D&B read as half time by both estimators
        (85.0, 85.0, "85 BPM? (170) · D min"),
        (95.0, 95.0, "95 BPM? (190) · D min"),
    ],
)
def test_octave_ambiguous_name_shows_double(bt, es, name):
    assert run(sig(t_bt=bt, t_es=es))["display"]["clip_name"] == name


def test_n11_per_dimension():
    r = run(sig(t_bt=120.0, t_es=120.0, es="F major"))
    assert r["display"]["clip_name"] == "120 BPM · D min / F maj?"


@pytest.mark.parametrize(
    "kw,name",
    [
        ({"artist": "Artist", "title": "Song"}, "Artist – Song"),
        ({"title": "Song"}, "Song"),
        ({"artist": "Artist", "youtube_id": "abc"}, "Artist"),
        ({"youtube_id": "abc"}, "YouTube abc"),
        ({"hhmm": "22:10"}, "Capture 22:10"),
        ({}, "Capture"),
        ({"artist": "  A\nB ", "title": "  x\t y"}, "A B – x y"),
    ],
)
def test_n12_n15_track_name(kw, name):
    assert track_name(**kw) == name


def test_n15_long_title_capped():
    n = track_name(artist="A", title="x" * 300, max_len=TH.naming.track_name_max)
    assert len(n) == TH.naming.track_name_max and n.endswith("…")


def test_n16_short_names_all_24():
    for t, tonic in enumerate(TONICS):
        assert Key(t, "major").short == f"{tonic} maj"
        assert Key(t, "minor").short == f"{tonic} min"
    assert "Gb" not in TONICS and "F#" in TONICS


def test_track_name_in_result():
    r = run(sig(), track=TrackInfo(youtube_id="xyz"))
    assert r["display"]["track_name"] == "YouTube xyz"


@pytest.mark.parametrize("level,color", [("green", 0x3DC300), ("yellow", 0xFFE600), ("red", 0xFF3636)])
def test_colors(level, color):
    changes = {"green": {}, "yellow": {"drift": 0.03}, "red": {"active_s": 5.0}}[level]
    r = run(sig(**changes))
    assert r["level"] == level and r["display"]["color_rgb"] == color


# ---------------- audit ----------------


@pytest.mark.parametrize("level", ["green", "yellow", "red"])
@pytest.mark.parametrize("calibrating", [True, False])
@pytest.mark.parametrize("cid", [CAPTURE_ID_AUDIT, CAPTURE_ID_NO_AUDIT])
def test_a01_truth_table(level, calibrating, cid):
    expected = level == "green" and calibrating and cid == CAPTURE_ID_AUDIT
    assert is_audit(level, calibrating, cid, 5) is expected


def test_a02_a07_audit_in_results():
    r = run(sig(), capture_id=CAPTURE_ID_AUDIT)
    assert r["audit"] is True and r["level"] == "green" and r["display"]["color_rgb"] == 0x3DC300
    assert run(sig(drift=0.03), capture_id=CAPTURE_ID_AUDIT)["audit"] is False
    assert run(sig(), capture_id=CAPTURE_ID_NO_AUDIT)["audit"] is False


def _uuid7(ms: int, rand: int) -> str:
    v = (ms << 80) | (0x7 << 76) | ((rand >> 62) & 0xFFF) << 64 | (0b10 << 62) | (rand & ((1 << 62) - 1))
    return str(uuid.UUID(int=v))


def test_a04_share_over_1000_ids():
    import random

    rng = random.Random(1234)
    ids = [_uuid7(1_766_000_000_000 + i, rng.getrandbits(74)) for i in range(1000)]
    share = sum(is_audit("green", True, i, 5) for i in ids) / len(ids)
    assert 0.15 <= share <= 0.25


def test_a09_same_millisecond_ids_spread():
    import random

    rng = random.Random(99)
    ids = [_uuid7(1_766_000_000_000, rng.getrandbits(74)) for _ in range(1000)]
    share = sum(is_audit("green", True, i, 5) for i in ids) / len(ids)
    assert 0.15 <= share <= 0.25


def test_a05_deterministic():
    assert audit_bucket(CAPTURE_ID_AUDIT, 5) == audit_bucket(CAPTURE_ID_AUDIT, 5) == 0


@pytest.mark.parametrize("cid", [None, "", "abc", "zzzz", "0193f2a4-6b1c-7d3e-9f00-4a5b6c7dzzzz"])
def test_a06_bad_ids_never_audited(cid):
    assert audit_bucket(cid, 5) is None
    assert is_audit("green", True, cid, 5) is False


def test_a03_a08_calibrated_flag():
    import dataclasses

    cal = dataclasses.replace(TH, calibrated=True)
    r = run(sig(), th=cal, capture_id=CAPTURE_ID_AUDIT)
    assert r["calibrating"] is False and r["audit"] is False and r["level"] == "green"
    r = run(sig(), capture_id=CAPTURE_ID_AUDIT)
    assert r["calibrating"] is True


# ---------------- relations ----------------


@pytest.mark.parametrize(
    "a,b,rel",
    [
        (101.99, 100, "same"),
        (102.0, 100, "same"),
        (102.01, 100, "different"),
        (98.0, 100, "same"),
        (87, 174, "octave"),
        (174, 87, "octave"),
        (87, 43.5, "octave"),
        (87, 174 * 1.0201, "octave"),  # spec checks |2r-1| too: 1.97 % -> octave
        (87, 174 * 1.03, "different"),
        (120, 80, "third"),
        (80, 120, "third"),
        (120, 81.6, "third"),
        (100, 133, "different"),
        (100, 70, "different"),
    ],
)
def test_b01_b04_bpm_rel(a, b, rel):
    assert bpm_rel(a, b, 0.02) == rel


@pytest.mark.parametrize("bad", [None, 0, -5, float("nan"), float("inf")])
def test_b06_invalid_never_same(bad):
    assert bpm_rel(bad, 100, 0.02) == "different"
    assert bpm_rel(100, bad, 0.02) == "different"
    assert meta_agrees(bad, 100, 0.04, 0.5) is False


def test_meta_agrees_tolerance():
    assert meta_agrees(104.0, 100.0, 0.04, 0.5)
    assert not meta_agrees(104.1, 100.0, 0.04, 0.5)
    assert meta_agrees(10.5, 10.0, 0.04, 0.5)  # ±0.5 BPM wins at low tempi


def test_b07_relative_pairs_all_24():
    for t in range(12):
        maj, mnr = Key(t, "major"), Key((t + 9) % 12, "minor")
        assert key_rel(maj, mnr) == key_rel(mnr, maj) == "relative"
    assert key_rel(parse_key("C major"), parse_key("C minor")) == "parallel"
    assert key_rel(parse_key("C major"), parse_key("G major")) == "fifth"
    assert key_rel(parse_key("C major"), parse_key("F major")) == "fifth"
    assert key_rel(parse_key("A minor"), parse_key("E minor")) == "fifth"
    assert key_rel(parse_key("C major"), parse_key("F# major")) == "other"
    assert key_rel(parse_key("Eb major"), parse_key("C minor")) == "relative"
    assert key_rel(parse_key("F# major"), parse_key("D# minor")) == "relative"


@pytest.mark.parametrize(
    "text,name",
    [
        ("D minor", "D minor"),
        ("D min", "D minor"),
        ("Dm", "D minor"),
        ("D Major", "D major"),
        ("Dmaj", "D major"),
        ("D", "D major"),
        ("C# minor", "Db minor"),
        ("Gb major", "F# major"),
        ("A# Major", "Bb major"),
        ("Bb major", "Bb major"),
        ("Cb major", "B major"),
        ("d", None),
        ("", None),
        ("H minor", None),
        ("D dorian", None),
        (None, None),
    ],
)
def test_b08_b09_b10_parse_key(text, name):
    k = parse_key(text)
    assert (k.name if k else None) == name


@pytest.mark.parametrize(
    "changes,prefix",
    [
        ({"t_bt": 69.96, "t_es": 69.96}, "70 BPM? (140) · "),  # double of the SHOWN number, not 139.9
        ({"t_bt": 95.04, "t_es": 95.04}, "95 BPM? (190) · "),
        ({"t_bt": 120.0, "t_es": 80.0, "t_meta": 80.0}, "120 BPM? (80) · "),  # red conflict: real runner-up
    ],
)
def test_octave_suffix_shows_competing_estimate(changes, prefix):
    assert run(sig(**changes))["display"]["clip_name"].startswith(prefix)
