"""Synthetic fixture generator: deterministic, complete, exact ground truth (F4-S*)."""

import hashlib
import json

import numpy as np
import pytest
import soundfile as sf

REQUIRED = {
    "click_70_Amin", "click_85_Dmin", "click_92_Fmaj", "click_128_Cmaj", "click_140_Emin",
    "click_171.43_Bbmaj", "click_174_Cmaj", "halftime_170_Amin", "meter34_120_Dmaj", "meter44_120_Dmaj",
    "static_120_Amin", "triads_100_Cmaj", "triads_100_Amin", "triads_100_F#maj", "triads_100_Ebmin",
    "short_5_120_Cmaj", "short_25_120_Cmaj", "steady_90_110_Gmaj", "splice_120_135", "phasejump_120_Cmaj",
    "silence_60", "pink_noise_60", "buffer_180_126_Gmin",
}  # fmt: skip


def test_s02_fixture_set_complete(make_mod):
    assert REQUIRED <= set(make_mod.FIXTURES)


def test_s01_deterministic(make_mod, tmp_path):
    only = ["click_92_Fmaj", "pink_noise_60", "splice_120_135"]
    a, b = tmp_path / "a", tmp_path / "b"
    make_mod.make(a, only)
    make_mod.make(b, only)
    for n in only:
        for ext in ("wav", "json"):
            ha = hashlib.sha256((a / f"{n}.{ext}").read_bytes()).hexdigest()
            assert ha == hashlib.sha256((b / f"{n}.{ext}").read_bytes()).hexdigest()


def test_s03_click_onsets_match_truth_within_1ms(make_mod, tmp_path):
    y, beats, _ = make_mod.render(128.0, 10.0, key=None, offset_s=0.11, kick_every=0)
    for t in beats:
        a = int(round(t * make_mod.SR))
        lo = max(0, a - 200)
        first = lo + int(np.flatnonzero(np.abs(y[lo : a + 200]) > 1e-4)[0])
        assert abs(first - t * make_mod.SR) / make_mod.SR < 0.001


def test_sidecar_and_wav_format(make_mod, tmp_path):
    make_mod.make(tmp_path, ["meter34_120_Dmaj"])
    truth = json.loads((tmp_path / "meter34_120_Dmaj.json").read_text())
    assert truth["true_bpm"] == 120.0 and truth["true_key"] == "D major" and truth["meter"] == 3
    assert truth["downbeats"] == truth["beats"][::3]
    info = sf.info(tmp_path / "meter34_120_Dmaj.wav")
    assert info.samplerate == 44100 and info.subtype == "PCM_24"


@pytest.mark.parametrize("bpm", [140.0, 171.43])
def test_quantized_grid_is_on_50fps(make_mod, bpm):
    g = make_mod.quantized_grid(bpm, 100)
    assert np.allclose(g * 50, np.round(g * 50))
