"""extract_signals with fake models: contract, nulls, coordinates, failures (F4-G*, K14-K16, N*)."""

import numpy as np
import pytest

from crate_capture.contracts import validate
from crate_capture.estimators import signals as sig
from crate_capture.estimators.signals import extract_signals

from .conftest import FakeSKey, fake_models, one_hot

SR = 44100


def audio(secs=60.0, sr=SR, amp=0.3):
    t = np.arange(int(secs * sr)) / sr
    return (amp * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def test_steady_valid_and_fields():
    s = extract_signals(audio(), SR, models=fake_models())
    validate("signals", s)
    assert s["schema"] == "signals/1"
    assert s["t_bt"] == pytest.approx(120.0) and s["t_es"] == pytest.approx(120.0)
    assert s["n_beats"] == 40 and s["phase_jumps"] == 0 and s["drift"] == pytest.approx(0, abs=1e-9)
    assert s["c_es"] == 3.8
    assert s["downbeat"] == {
        "n": 10,
        "spacing_mode": 4,
        "spacing_share": 1.0,
        "anchor_s": 0.25,
        "beats_per_bar": 4,
    }
    assert s["sk_top"][0][0] == "C major" and s["sk_windows"] == 5 and s["sk_vote"] == 1.0
    assert s["es_key"] == ["C major", 0.9]
    assert s["es_key_alt"] == {"temperley": ["C major", 0.8], "bgate": None}
    assert s["active_s"] == pytest.approx(60.0)
    assert 60 / s["lsfit"]["period_s"] == pytest.approx(s["t_bt"])


def test_g03_meta_and_health_pass_through_not_computed():
    s = extract_signals(audio(), SR, models=fake_models())
    assert s["t_meta"] is None and s["k_meta"] is None and s["health"] == sig.neutral_health()
    h = {"dropped_quanta": 2, "playback_rate": 1.0, "timeline_present": True, "region_spans_tracks": False}
    s = extract_signals(audio(), SR, models=fake_models(), health=h, t_meta=174.0, k_meta="C major")
    validate("signals", s)
    assert (s["t_meta"], s["k_meta"], s["health"]) == (174.0, "C major", h)


def test_clip_offset_converts_every_time_to_clip_coordinates():
    """Wave 1: all times are seconds from the start of clip.wav. Segment starts 10 s before the clip."""
    beats = 0.5 * np.arange(80) + 0.3
    s = extract_signals(audio(), SR, clip_offset_s=10.0, models=fake_models(beats=beats))
    validate("signals", s)
    assert s["beats_clip_s"][0] == pytest.approx(0.3 - 10.0)
    assert s["downbeat"]["anchor_s"] == pytest.approx(0.3)  # downbeat at seg 10.3 s = first >= 0 in clip
    assert s["t_bt"] == pytest.approx(120.0)
    assert s["lsfit"]["intercept_s"] == pytest.approx(0.3 - 10.0)


def test_g02_few_beats_nulls_and_valid():
    s = extract_signals(audio(), SR, models=fake_models(beats=0.5 * np.arange(5), ticks=np.zeros(0)))
    validate("signals", s)
    assert s["t_bt"] is None and s["drift"] is None and s["lsfit"] is None and s["t_es"] is None
    assert s["n_beats"] == 5


def test_n01_silence_all_nulls_models_not_called():
    m = fake_models(bt_raises=AssertionError("called"), rhythm_raises=AssertionError("called"))
    m.skey = FakeSKey(fn=lambda w: (_ for _ in ()).throw(AssertionError("called")))
    s = extract_signals(np.zeros(60 * SR, dtype=np.float32), SR, models=m)
    validate("signals", s)
    assert s["active_s"] == 0 and s["n_beats"] == 0 and s["t_bt"] is None and s["t_es"] is None
    assert s["c_es"] is None and s["sk_top"] == [] and s["sk_margin"] is None and s["sk_vote"] is None
    assert s["es_key"] is None and s["downbeat"]["anchor_s"] is None


@pytest.mark.parametrize("secs", [0.2, 0.9])
def test_n04_tiny_clip_nulls(secs):
    s = extract_signals(audio(secs), SR, models=fake_models(bt_raises=AssertionError("called")))
    validate("signals", s)
    assert s["t_bt"] is None and s["sk_top"] == []


def test_k14_k15_estimator_exceptions_become_nulls(caplog):
    m = fake_models(
        bt_raises=RuntimeError("bt"), rhythm_raises=RuntimeError("es"), key_raises=RuntimeError("k")
    )
    m.skey = FakeSKey(fn=lambda w: (_ for _ in ()).throw(MemoryError("oom")))
    s = extract_signals(audio(), SR, models=m)
    validate("signals", s)
    assert s["t_bt"] is None and s["t_es"] is None and s["c_es"] is None
    assert s["es_key"] is None and s["sk_top"] == [] and s["sk_vote"] is None
    assert sum("estimator failed" in r.message for r in caplog.records) >= 4


def test_k07_single_window_short_clip_vote_null():
    s = extract_signals(audio(15.0), SR, models=fake_models(beats=0.5 * np.arange(30)))
    validate("signals", s)
    assert s["sk_windows"] == 1 and s["sk_vote"] is None and s["sk_margin"] is not None


def test_windows_run_one_at_a_time_and_peak_normalised():
    sk = FakeSKey()
    extract_signals(audio(90.0, amp=0.01), SR, models=fake_models(skey=sk))
    assert len(sk.calls) == 8
    assert all(len(w) == 20 * 22050 for w in sk.calls)
    assert all(np.max(np.abs(w)) == pytest.approx(1.0, abs=1e-6) for w in sk.calls)


def test_k04_level_independent_key():
    """Peak normalisation per window: gain x0.1 and x10 give the same S-KEY input."""
    seen = []
    sk = FakeSKey(fn=lambda w: (seen.append(w.copy()), one_hot("C Major"))[1])
    for g in (0.1, 1.0, 10.0):
        extract_signals(audio(25.0) * g, SR, models=fake_models(skey=sk))
    a, b, c = seen[0], seen[2], seen[4]
    assert np.max(np.abs(a - b)) < 1e-5 and np.max(np.abs(c - b)) < 1e-5


def test_silent_window_does_not_vote():
    y = np.concatenate([audio(30.0), np.zeros(30 * SR, dtype=np.float32)])
    sk = FakeSKey()
    s = extract_signals(y, SR, models=fake_models(skey=sk))
    assert s["sk_windows"] == len(sk.calls) < 5


def test_essentia_quantized_bpm_never_used():
    """t_es is the LS fit over ticks; the rhythm wrapper only returns ticks and confidence."""
    ticks = (60 / 174.0) * np.arange(150)
    s = extract_signals(audio(), SR, models=fake_models(ticks=ticks))
    assert s["t_es"] == pytest.approx(174.0, rel=1e-9)  # Essentia's own bpm would say 172.27


def test_c_es_negative_or_nan_is_null():
    for bad in (float("nan"), -1.0):
        s = extract_signals(audio(), SR, models=fake_models(c_es=bad))
        validate("signals", s)
        assert s["c_es"] is None


def test_g08_no_state_leak_between_calls():
    m1 = fake_models(beats=0.5 * np.arange(40))
    m2 = fake_models(beats=(60 / 90) * np.arange(40))
    a = extract_signals(audio(), SR, models=m1)
    extract_signals(audio(), SR, models=m2)
    assert extract_signals(audio(), SR, models=m1) == a


def test_stereo_and_rate_independence():
    y = np.stack([audio(30.0, sr=48000), np.zeros(30 * 48000, dtype=np.float32)], axis=1)
    s = extract_signals(y, 48000, models=fake_models())
    validate("signals", s)
    assert s["active_s"] == pytest.approx(30.0)


def test_k16_models_loaded_once(monkeypatch):
    """load_models caches per process; the second call does not reload."""
    sentinel = fake_models()
    monkeypatch.setattr(sig, "_models", sentinel)
    before = sig.load_count
    assert sig.load_models() is sentinel and sig.load_models() is sentinel
    assert sig.load_count == before


def test_estimator_stamp_pins():
    st = sig.estimator_stamp("8c328b45f59d8dd3")
    assert st["beat_this"] == "1.1.0+final0.8c328b45"
    assert st["skey"] == "80d9590" and st["signals_schema"] == "signals/1"
    assert st["essentia"].startswith("2.1")
