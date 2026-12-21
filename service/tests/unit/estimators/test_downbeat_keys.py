"""Downbeat spacing/anchor (F4-D*) and key names, windows, vote (F4-K*)."""

import numpy as np
import pytest

from crate_capture.estimators import downbeat as dbm
from crate_capture.estimators import keys as km

from .conftest import SKEY_CLASSES, one_hot

# ---------- downbeat ----------


def test_4_4_accents():
    beats = 0.5 * np.arange(64)
    d = dbm.downbeat_signals(beats, beats[::4])
    assert (d.n, d.spacing_mode, d.spacing_share, d.green, d.beats_per_bar) == (16, 4, 1.0, True, 4)
    assert d.anchor_s == 0.0


def test_3_4():
    beats = 0.5 * np.arange(60)
    d = dbm.downbeat_signals(beats, beats[1::3])
    assert d.spacing_mode == 3 and d.beats_per_bar == 3 and d.anchor_s == 0.5


def test_t7_static_harmony_downbeat_on_every_beat():
    beats = 0.5 * np.arange(32) + 0.2
    d = dbm.downbeat_signals(beats, beats)
    assert d.spacing_mode == 1 and not d.green
    assert d.beats_per_bar == 4  # not green -> default 4
    assert d.anchor_s == pytest.approx(0.2)  # first beat, not first downbeat


def test_nearest_beat_and_tie_goes_earlier():
    beats = np.array([0.0, 1.0, 2.0, 3.0])
    assert dbm.nearest_beat_indices(beats, np.array([0.4, 0.5, 0.6, 2.9, 9.0])).tolist() == [0, 0, 1, 3, 3]


def test_spacing_share_exact():
    assert dbm.spacing_stats(np.array([0, 4, 8, 11, 15, 19])) == (4, 0.8)


def test_spacing_mode_tie_smaller():
    assert dbm.spacing_stats(np.array([0, 3, 7])) == (3, 0.5)


@pytest.mark.parametrize("downs", [[], [1.0]])
def test_fewer_than_2_downbeats_no_nan(downs):
    beats = 0.5 * np.arange(16)
    d = dbm.downbeat_signals(beats, np.array(downs))
    assert d.n == len(downs) and d.spacing_mode is None and d.spacing_share is None and not d.green
    assert d.anchor_s == 0.0


def test_anchor_skips_negative_times_and_null_when_none():
    beats = 0.5 * np.arange(32) - 3.1  # clip starts inside the segment
    d = dbm.downbeat_signals(beats, beats[::4])
    assert d.green and d.anchor_s == pytest.approx(beats[::4][beats[::4] >= 0][0])
    assert dbm.downbeat_signals(np.zeros(0), np.zeros(0)).anchor_s is None
    assert dbm.downbeat_signals(np.array([-2.0, -1.0]), np.zeros(0)).anchor_s is None


def test_green_rule_matches_spec():
    assert dbm.downbeat_green(3, 4, 0.8)
    assert not dbm.downbeat_green(2, 4, 1.0)
    assert not dbm.downbeat_green(5, 2, 1.0)
    assert not dbm.downbeat_green(5, 4, 0.79)


# ---------- key names ----------


@pytest.mark.parametrize(
    "raw,want",
    [
        ("D# Major", "Eb major"), ("C# minor", "Db minor"), ("G# Major", "Ab major"),
        ("Bb minor", "Bb minor"),
        ("F# Major", "F# major"), ("Gb major", "F# major"), ("A#m", "Bb minor"), ("Eb", "Eb major"),
        ("f#m", "F# minor"), ("E minor", "E minor"), ("Cb Major", "B major"),
    ],
)  # fmt: skip
def test_parse_key(raw, want):
    assert km.parse_key(raw) == want


def test_every_skey_class_normalises_and_no_gb():
    names = [km.parse_key(c) for c in SKEY_CLASSES]
    assert len(set(names)) == 24
    assert not any(n.startswith(("Gb", "D#", "C#", "G#", "A#")) for n in names)


def test_essentia_names():
    assert km.key_name("C#", "minor") == "Db minor"
    assert km.key_name("Eb", "major") == "Eb major"
    with pytest.raises(km.KeyNameError):
        km.key_name("H", "major")
    with pytest.raises(km.KeyNameError):
        km.key_name("C", "dorian")


# ---------- windows ----------


@pytest.mark.parametrize(
    "dur,n",
    [
        (90.0, 8),
        (5.0, 1),
        (19.9, 1),
        (20.0, 1),
        (20.1, 1),
        (25.0, 2),
        (29.9, 2),
        (30.0, 2),
        (31.0, 2),
        (120.0, 11),
        (180.0, 17),
    ],  # fmt: skip
)
def test_window_counts(dur, n):
    starts = km.window_starts(dur)
    assert len(starts) == n
    assert starts[0] == 0.0
    assert all(s + km.WINDOW_S <= dur + 1e-6 for s in starts) or n == 1


def test_window_end_aligned_tail():
    assert km.window_starts(25.0) == [0.0, 5.0]
    assert km.window_starts(95.0)[-1] == 75.0


# ---------- aggregation ----------


def test_aggregate_exact():
    w = [one_hot("C Major", 0.7), one_hot("C Major", 0.6), one_hot("A minor", 0.9)]
    v = km.aggregate(w, SKEY_CLASSES)
    p = np.mean(w, axis=0)
    assert v.p.sum() == pytest.approx(1.0, abs=1e-9)
    assert v.top[0][0] == "C major" and v.top[0][1] == pytest.approx(p[3])
    assert v.top[1][0] == "A minor" and v.top[1][1] == pytest.approx(p[22])
    assert v.margin == pytest.approx(p[3] - p[22])
    assert v.vote == pytest.approx(2 / 3)
    assert v.n_windows == 3


def test_single_window_vote_is_null():
    """KEY_SINGLE_WINDOW: one window must never produce the vacuous vote 1.0 (R1)."""
    v = km.aggregate([one_hot("C Major")], SKEY_CLASSES)
    assert v.vote is None and v.n_windows == 1 and v.margin > 0


def test_aggregate_drops_bad_windows_and_none_when_empty():
    bad = np.full(24, np.nan)
    assert km.aggregate([bad], SKEY_CLASSES) is None
    assert km.aggregate([], SKEY_CLASSES) is None
    v = km.aggregate([bad, one_hot("E minor"), one_hot("E minor")], SKEY_CLASSES)
    assert v.n_windows == 2 and v.top[0][0] == "E minor"
