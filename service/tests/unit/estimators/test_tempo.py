"""LS tempo fit, phase-jump split, drift (spec §4.2; T4; test plan F4-B*, F4-J*)."""

import numpy as np
import pytest

from crate_capture.estimators import tempo as tm
from crate_capture.estimators.tempo import Piece, ls_fit, split_pieces, tempo_signals

from .conftest import load_make

quantized_grid = load_make().quantized_grid


def median_ibi_bpm(beats):
    """The estimator the charter forbids; here only to prove the test catches it."""
    return 60.0 / float(np.median(np.diff(beats)))


TEMPI = [70.0, 85.0, 92.0, 128.0, 140.0, 171.43, 174.0]


@pytest.mark.parametrize("bpm", TEMPI)
def test_exact_grid_recovers_tempo(bpm):
    beats = 0.3 + (60 / bpm) * np.arange(120)
    assert tempo_signals(beats).bpm == pytest.approx(bpm, rel=1e-9)


@pytest.mark.parametrize("bpm", TEMPI)
def test_t4_frame_quantized_grid_within_0_1_percent(bpm):
    """T4: 50 fps beat grid (20 ms), 60 s. LS slope within 0.1%."""
    beats = quantized_grid(bpm, int(60 * bpm / 60), fps=50.0, offset_s=0.013)
    got = tempo_signals(beats).bpm
    assert abs(got / bpm - 1) < 0.001


@pytest.mark.parametrize("bpm", [140.0, 171.43])
def test_t4_median_gap_bias_is_caught(bpm):
    """The median-IBI estimator on the same quantized beats is off by > 0.1% (it would fail T4).

    172 beats = 171 IBIs (odd), so the median is one of the two frame-quantized gaps, never their mean.
    """
    beats = quantized_grid(bpm, 172, fps=50.0, offset_s=0.013)
    assert abs(median_ibi_bpm(beats) / bpm - 1) > 0.001
    assert abs(tempo_signals(beats).bpm / bpm - 1) < 0.001


def test_t4_median_bias_reaches_charter_figure():
    """171.43 BPM on a 50 fps grid: median gap 0.34 s -> 176.47 BPM (+2.9%), as the charter says."""
    beats = quantized_grid(171.43, 172, fps=50.0)
    assert median_ibi_bpm(beats) / 171.43 - 1 == pytest.approx(0.0294, abs=0.0005)


def test_octave_half_time_beats_are_reported_not_corrected():
    """A tracker that returns every other beat of a 174 click gives 87: F4 reports it as is (F5 handles)."""
    beats = quantized_grid(174.0, 174, fps=50.0)[::2]
    assert tempo_signals(beats).bpm == pytest.approx(87.0, rel=1e-3)


def test_octave_double_time_beats_are_reported_not_corrected():
    beats = quantized_grid(85.0 * 2, 170, fps=50.0)
    assert tempo_signals(beats).bpm == pytest.approx(170.0, rel=1e-3)


@pytest.mark.parametrize("n_pieces", [1, 3])
def test_ls_shared_slope_exact(n_pieces):
    s = 0.4321
    pieces = [
        Piece(a + s * np.arange(n)) for a, n in zip([0.1, 13.37, 40.0][:n_pieces], [9, 5, 12], strict=False)
    ]
    fit = ls_fit(pieces)
    assert fit.period_s == pytest.approx(s, abs=1e-12)
    for p, a in zip(pieces, fit.intercepts_s, strict=True):
        assert a == pytest.approx(p.beats[0], abs=1e-12)


def test_lsfit_period_consistent_with_bpm():
    ts = tempo_signals(quantized_grid(128.0, 64))
    assert 60.0 / ts.fit.period_s == pytest.approx(ts.bpm, abs=1e-9)


@pytest.mark.parametrize("n,expect_null", [(7, True), (8, False)])
def test_t_bt_null_below_8_beats(n, expect_null):
    ts = tempo_signals(0.5 * np.arange(n))
    assert (ts.bpm is None) is expect_null
    if expect_null:
        assert ts.fit is None and ts.drift is None


def test_no_beats():
    ts = tempo_signals(np.zeros(0))
    assert (
        ts.n_beats == 0 and ts.bpm is None and ts.drift is None and ts.ibi_cv is None and ts.phase_jumps == 0
    )


def _with_ibi(ratio):
    """20 beats at 0.5 s, one IBI of ``0.5*(1+ratio)``, then 20 more."""
    a = 0.5 * np.arange(20)
    b = a[-1] + 0.5 * (1 + ratio) + 0.5 * np.arange(20)
    return np.concatenate([a, b])


@pytest.mark.parametrize("ratio,jumps", [(0.349, 0), (0.351, 1)])
def test_split_boundary(ratio, jumps):
    assert split_pieces(_with_ibi(ratio))[1] == jumps


def test_phase_jump_splits_and_keeps_shared_slope():
    beats = _with_ibi(0.5)  # grid shifted by a quarter beat
    ts = tempo_signals(beats)
    assert ts.phase_jumps == 1 and len(ts.pieces) == 2
    assert ts.bpm == pytest.approx(120.0, rel=1e-9)
    # a single-line fit over the jump would be biased
    naive = 60 / np.polyfit(np.arange(len(beats)), beats, 1)[0]
    assert abs(naive / 120 - 1) > 0.005


def test_missed_beat_is_a_split_and_does_not_bias():
    beats = np.delete(0.5 * np.arange(41), 20)  # one IBI = 2x median
    ts = tempo_signals(beats)
    assert ts.phase_jumps == 1
    assert ts.bpm == pytest.approx(120.0, rel=1e-9)


def test_pieces_shorter_than_4_dropped():
    beats = np.concatenate([0.5 * np.arange(3), 5 + 0.5 * np.arange(10), 20 + 0.5 * np.arange(3)])
    pieces, jumps = split_pieces(beats)
    assert jumps == 2
    assert [len(p.beats) for p in pieces] == [10]


def test_steady_90_beats_no_jumps():
    assert tempo_signals(quantized_grid(110.0, 90)).phase_jumps == 0


def test_drift_constant_tempo_near_zero():
    assert tempo_signals(0.5 * np.arange(64)).drift == pytest.approx(0.0, abs=1e-12)


def test_drift_exact_on_constructed_windows():
    """Two 8-beat windows at 120 and 132 BPM inside one piece: CV = std/mean of [120, 132]."""
    a = 0.5 * np.arange(8)
    b = a[-1] + 60 / 132 + (60 / 132) * np.arange(8)
    ts = tempo_signals(np.concatenate([a, b]))
    assert ts.phase_jumps == 0
    w = tm.window_bpms(list(ts.pieces))
    assert w == pytest.approx([120.0, 132.0])
    assert ts.drift == pytest.approx(np.std([120.0, 132.0]) / np.mean([120.0, 132.0]))


def test_drift_ramp_exceeds_threshold():
    """A tempo ramp 110 -> 130 BPM over 64 beats: drift > 0.02 (TEMPO_DRIFT territory)."""
    bpm = np.linspace(110, 130, 64)
    beats = np.concatenate([[0.0], np.cumsum(60 / bpm[:-1])])
    assert tempo_signals(beats).drift > 0.02


def test_drift_null_below_two_windows():
    ts = tempo_signals(0.5 * np.arange(15))
    assert ts.bpm is not None and ts.drift is None


def test_ibi_cv_exact():
    ibis = np.array([0.5, 0.5, 0.5, 0.6, 0.4, 0.5, 0.55])
    beats = np.concatenate([[0], np.cumsum(ibis)])
    med = np.median(ibis)
    want = 1.4826 * np.median(np.abs(ibis - med)) / med
    assert tempo_signals(beats).ibi_cv == pytest.approx(want)
