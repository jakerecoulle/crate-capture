"""F4 review fixes: M1 BPM plausibility bound, M2 near-silent S-KEY windows, CI S-KEY guard, minors."""

import numpy as np
import pytest

from crate_capture.audio import io
from crate_capture.contracts import validate
from crate_capture.estimators import essentia_key, essentia_rhythm, params
from crate_capture.estimators import tempo as tm
from crate_capture.estimators.signals import Models, extract_signals

from .conftest import FakeSKey, fake_models

SR = 44100


def tone(secs, amp=0.3, sr=SR):
    t = np.arange(int(secs * sr)) / sr
    return (amp * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


# ---------- M1: tempo plausibility ----------


@pytest.mark.parametrize("bpm,ok", [(19.0, False), (20.0, True), (400.0, True), (738.3, False)])
def test_bpm_bound(bpm, ok):
    ts = tm.tempo_signals((60 / bpm) * np.arange(40))
    assert (ts.bpm is not None) is ok
    assert ts.implausible is (not ok)
    if not ok:
        assert ts.fit is None and ts.drift is None


def test_implausible_t_es_is_null_with_note():
    ticks = (60 / 738.3) * np.arange(122)
    s = extract_signals(tone(60), SR, models=fake_models(ticks=ticks, c_es=1.63))
    validate("signals", s)
    assert s["t_es"] is None and s["c_es"] is None
    assert s["notes"] == ["T_ES_IMPLAUSIBLE"]
    assert s["t_bt"] == pytest.approx(120.0)  # the other estimator is untouched


def test_implausible_t_bt_is_null_with_note():
    s = extract_signals(tone(60), SR, models=fake_models(beats=(60 / 500) * np.arange(100)))
    validate("signals", s)
    assert s["t_bt"] is None and s["lsfit"] is None and s["drift"] is None
    assert "T_BT_IMPLAUSIBLE" in s["notes"]


def test_steady_has_no_notes():
    assert extract_signals(tone(60), SR, models=fake_models())["notes"] == []


def test_single_click_then_silence_real_essentia():
    """Reviewer repro: 200 samples at 0.9 then 10 s of zeros. Essentia ticks at ~738 BPM over the
    silence; F4 must never emit that. Real Essentia (CI-safe); Beat This and S-KEY are fakes."""
    y = np.zeros(200 + 10 * SR, dtype=np.float32)
    y[:200] = 0.9
    m = Models(
        beat_this=lambda y22: (np.zeros(0), np.zeros(0)),
        skey=FakeSKey(),
        rhythm=essentia_rhythm.rhythm,
        es_keys=essentia_key.es_keys,
    )
    s = extract_signals(y, SR, models=m)
    validate("signals", s)
    assert s["t_es_n"] >= 8  # Essentia did tick over the silence (122 ticks, ~738 BPM)
    assert s["t_es"] is None and s["c_es"] is None and s["notes"] == ["T_ES_IMPLAUSIBLE"]


# ---------- M2: near-silent windows do not vote ----------


def test_noise_floor_windows_do_not_vote():
    noise = (1e-5 * np.random.default_rng(0).standard_normal(30 * SR)).astype(np.float32)  # ~-100 dBFS
    y = np.concatenate([tone(30), noise])
    sk = FakeSKey()
    s = extract_signals(y, SR, models=fake_models(skey=sk))
    # windows start 0, 10, 20, 30, 40 s; 30 and 40 are pure noise floor
    assert len(sk.calls) == 3 and s["sk_windows"] == 3
    for w in sk.calls:
        assert io.active_seconds(w, 22050) >= 0.5 * len(w) / 22050 - 1e-9


def test_all_noise_floor_no_key():
    noise = (1e-5 * np.random.default_rng(1).standard_normal(30 * SR)).astype(np.float32)
    sk = FakeSKey()
    s = extract_signals(noise, SR, models=fake_models(skey=sk))
    validate("signals", s)
    assert sk.calls == [] and s["sk_top"] == [] and s["sk_margin"] is None and s["sk_vote"] is None


def test_thresholds_toml_overrides(tmp_path):
    p = tmp_path / "thresholds.toml"
    p.write_text(
        "[estimators.key]\nwindow_min_active = 0.9\nwindow_s = 15\n[estimators.bpm]\nbpm_max = 300\n"
        "[key]\nwindow_s = 99\n"  # a scoring [key] table is not an estimator override
    )
    got = params.params(p)
    assert got["key"]["window_min_active"] == 0.9 and got["key"]["window_s"] == 15.0
    assert got["key"]["hop_s"] == 10.0 and got["bpm"]["bpm_max"] == 300.0 and got["bpm"]["bpm_min"] == 20.0


def test_defaults_match_spec():
    d = params.DEFAULTS
    assert d["key"]["window_s"] == 20.0 and d["key"]["hop_s"] == 10.0
    assert (d["bpm"]["bpm_min"], d["bpm"]["bpm_max"]) == (20.0, 400.0)


# ---------- CI guard (F1 review m4) ----------


def test_skey_checkpoint_refused_under_crate_ci(monkeypatch):
    from skey.key_detection import load_checkpoint

    monkeypatch.setenv("CRATE_CI", "1")
    with pytest.raises(RuntimeError, match="CRATE_CI"):
        load_checkpoint(None)


# ---------- m5: integer PCM ----------


def test_int16_pcm_scaled():
    y = (tone(1.0, amp=0.5) * 32767).astype(np.int16)
    m = io.to_mono(np.stack([y, y], axis=1))
    assert m.dtype == np.float32 and np.max(np.abs(m)) == pytest.approx(0.5, abs=1e-3)


def test_non_numeric_audio_rejected():
    with pytest.raises(ValueError):
        io.to_mono(np.array(["a", "b"]))
