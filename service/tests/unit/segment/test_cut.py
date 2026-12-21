"""F7 clip cut: ``clip.wav`` frame-exact to the region (test plan C01-C15, E01-E08)."""

from __future__ import annotations

import hashlib
import os
import threading

import numpy as np
import pytest
import soundfile as sf

from crate_capture.audio.cut import CutError, cut_clip
from crate_capture.audio.io import UnsupportedAudio
from crate_capture.audio.segment import SegmentError, prepare

from .buffers import make_buffer, make_meta, ramp_pcm24, write_wav


def read_int(path):
    return sf.read(str(path), dtype="int32", always_2d=True)[0]


@pytest.fixture
def ramp(tmp_path):
    data = ramp_pcm24(48000 * 5, 2)
    p = tmp_path / "buffer.wav"
    sf.write(str(p), data, 48000, subtype="PCM_24")
    return p, data


@pytest.mark.parametrize(("a", "b"), [(0, 240000), (12345, 54321), (0, 1), (239999, 240000), (100, 148)])
def test_cut_is_bit_exact_slice(ramp, tmp_path, a, b):
    src, data = ramp
    info = cut_clip(src, a, b, tmp_path / "clip.wav")
    got = read_int(info.path)
    assert info.frames == b - a == got.shape[0]
    assert np.array_equal(got, data[a:b])
    assert got[0, 0] >> 8 == a % (1 << 23) and got[-1, 0] >> 8 == (b - 1) % (1 << 23)
    assert info.sha256 == hashlib.sha256(data[a:b].astype("<i4").tobytes()).hexdigest()
    f = sf.info(str(info.path))
    assert (f.samplerate, f.channels, f.subtype, f.format) == (48000, 2, "PCM_24", "WAV")


@pytest.mark.parametrize("sr", [44100, 48000, 88200, 96000])
@pytest.mark.parametrize(
    ("subtype", "channels"),
    [("PCM_24", 1), ("PCM_24", 2), ("PCM_16", 2), ("FLOAT", 2), ("PCM_24", 6), ("PCM_32", 1)],
)
def test_rates_depths_channels_preserved(tmp_path, sr, subtype, channels):
    rng = np.random.default_rng(sr + channels)
    y = rng.uniform(-0.9, 0.9, (sr // 2, channels))
    src = write_wav(tmp_path / "b.wav", y, sr, subtype)
    dtype = "float32" if subtype == "FLOAT" else "int32"
    full = sf.read(str(src), dtype=dtype, always_2d=True)[0]
    info = cut_clip(src, 1000, sr // 2 - 7, tmp_path / "clip.wav")
    got = sf.read(str(info.path), dtype=dtype, always_2d=True)[0]
    assert np.array_equal(got, full[1000 : sr // 2 - 7])
    f = sf.info(str(info.path))
    assert (f.samplerate, f.channels, f.subtype) == (sr, channels, subtype)


def test_three_tone_cut_has_the_right_tone(tmp_path):
    y, spans = make_buffer([("a", 2, "tone:220"), ("b", 2, "tone:440"), ("c", 2, "tone:880")], 48000, 2)
    src = write_wav(tmp_path / "b.wav", y, 48000)
    a, b = spans["b"]
    info = cut_clip(src, a, b, tmp_path / "clip.wav")
    x = sf.read(str(info.path))[0][:, 0]
    spec = np.abs(np.fft.rfft(x * np.hanning(len(x))))
    assert abs(np.argmax(spec) * 48000 / len(x) - 440) <= 1


def test_peak_over_all_channels(tmp_path):
    y = np.zeros((48000, 2))
    y[:, 0] = 0.25 * np.sin(np.arange(48000) / 10)
    y[:, 1] = -y[:, 0]  # anti-phase: the mono mix is 0, the clip is not silent
    src = write_wav(tmp_path / "b.wav", y, 48000)
    assert cut_clip(src, 0, 48000, tmp_path / "c.wav").peak == pytest.approx(0.25, abs=1e-3)
    z = write_wav(tmp_path / "z.wav", np.zeros((4800, 2)), 48000)
    assert cut_clip(z, 0, 4800, tmp_path / "zc.wav").peak == 0.0


@pytest.mark.parametrize(
    ("a", "b"), [(-1, 10), (10, 10), (20, 10), (0, 240001), (0.0, 10), (None, 10), (True, 9)]
)
def test_bad_region_is_an_error_never_clamped(ramp, tmp_path, a, b):
    with pytest.raises(CutError):
        cut_clip(ramp[0], a, b, tmp_path / "clip.wav")
    assert not (tmp_path / "clip.wav").exists()


def test_unreadable_and_float64_rejected(tmp_path):
    bad = tmp_path / "bad.wav"
    bad.write_bytes(b"RIFF....garbage")
    with pytest.raises(UnsupportedAudio):
        cut_clip(bad, 0, 1, tmp_path / "c.wav")
    with pytest.raises(UnsupportedAudio):
        cut_clip(tmp_path / "missing.wav", 0, 1, tmp_path / "c.wav")
    d = write_wav(tmp_path / "d.wav", np.zeros(100), 48000, "DOUBLE")
    with pytest.raises(UnsupportedAudio):
        cut_clip(d, 0, 10, tmp_path / "c.wav")


def test_truncated_buffer(ramp, tmp_path):
    src, _ = ramp
    raw = src.read_bytes()
    t = tmp_path / "t.wav"
    t.write_bytes(raw[: len(raw) // 2])  # header still claims the full data size
    n = sf.info(str(t)).frames
    with pytest.raises((CutError, UnsupportedAudio)):
        cut_clip(t, 0, max(n, 240000), tmp_path / "c.wav")
    assert not (tmp_path / "c.wav").exists()
    assert not [p for p in tmp_path.iterdir() if p.name.endswith(".tmp")]


def test_existing_identical_clip_is_reused(ramp, tmp_path):
    dest = tmp_path / "clip.wav"
    cut_clip(ramp[0], 10, 5000, dest)
    st = dest.stat()
    info = cut_clip(ramp[0], 10, 5000, dest)
    assert dest.stat().st_ino == st.st_ino and info.frames == 4990


def test_existing_different_clip_is_replaced(ramp, tmp_path, caplog):
    dest = tmp_path / "clip.wav"
    cut_clip(ramp[0], 0, 100, dest)
    info = cut_clip(ramp[0], 10, 5000, dest)
    assert np.array_equal(read_int(dest), ramp[1][10:5000]) and info.frames == 4990
    dest.write_bytes(b"corrupt")
    cut_clip(ramp[0], 10, 5000, dest)
    assert np.array_equal(read_int(dest), ramp[1][10:5000])


def test_deterministic_bytes(ramp, tmp_path):
    a = cut_clip(ramp[0], 7, 99999, tmp_path / "a.wav").path.read_bytes()
    b = cut_clip(ramp[0], 7, 99999, tmp_path / "b.wav").path.read_bytes()
    assert a == b


def test_crash_mid_write_leaves_no_clip(ramp, tmp_path, monkeypatch):
    calls = {"n": 0}
    real = sf.SoundFile.write

    def boom(self, data):
        calls["n"] += 1
        if calls["n"] == 2:
            raise OSError("disk full")
        return real(self, data)

    monkeypatch.setattr(sf.SoundFile, "write", boom)
    with pytest.raises(OSError):
        cut_clip(ramp[0], 0, 200000, tmp_path / "clip.wav")
    assert os.listdir(tmp_path) == ["buffer.wav"]
    monkeypatch.undo()
    assert cut_clip(ramp[0], 0, 200000, tmp_path / "clip.wav").frames == 200000


def test_concurrent_cuts(ramp, tmp_path):
    errs = []

    def run(i):
        try:
            cut_clip(ramp[0], i, 100000 + i, tmp_path / f"c{i}" / "clip.wav")
        except Exception as e:  # pragma: no cover - reported below
            errs.append(e)

    ts = [threading.Thread(target=run, args=(i,)) for i in range(6)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert not errs
    for i in range(6):
        assert np.array_equal(read_int(tmp_path / f"c{i}" / "clip.wav"), ramp[1][i : 100000 + i])


def test_no_aligned_clip_is_written(ramp, tmp_path):
    cut_clip(ramp[0], 0, 1000, tmp_path / "clip.wav")
    assert not (tmp_path / "clip_aligned.wav").exists()


# ---------------------------------------------------------------- prepare (cut + decode + plan)


def test_prepare_t9_cuts_both_songs_and_plans_one(tmp_path):
    sr = 8000
    y, spans = make_buffer([("A", 100, "tone:220"), ("B", 80, "tone:330")], sr, 2)
    src = write_wav(tmp_path / "buffer.wav", y, sr)
    meta = make_meta(len(y), sr, (90, 115), tracks=[(0, "A"), (100, "B")], channels=2, bsf=4242)
    pr = prepare(src, meta, tmp_path / "clip.wav")
    assert pr.clip.frames == 25 * sr and pr.plan.clip_len_s == 25.0
    assert "REGION_SPANS_TRACKS" in pr.plan.reasons and not pr.plan.skip_analysis
    a, b = pr.plan.segment
    assert spans["B"][0] < a and len(pr.segment_samples()) == b - a
    full = read_int(src)
    assert np.array_equal(read_int(pr.clip.path), full[90 * sr : 115 * sr])


def test_prepare_channel_mismatch(tmp_path):
    y, _ = make_buffer([("A", 5, "tone:220")], 8000, 2)
    src = write_wav(tmp_path / "b.wav", y, 8000)
    meta = make_meta(len(y), 8000, (1, 2), channels=1)
    with pytest.raises(SegmentError):
        prepare(src, meta, tmp_path / "clip.wav")


def test_prepare_silent_region_anti_phase_uses_clip_peak(tmp_path):
    sr = 8000
    y = np.zeros((40 * sr, 2))
    y[:, 0] = 0.3 * np.sin(np.arange(40 * sr) / 7)
    y[:, 1] = -y[:, 0]
    src = write_wav(tmp_path / "b.wav", y, sr)
    pr = prepare(src, make_meta(len(y), sr, (5, 35), tracks=[(0, "A")], channels=2), tmp_path / "clip.wav")
    assert "SILENT_CAPTURE" not in pr.plan.reasons  # samples are not zero, only the mono mix is
    assert "SILENT_INPUT" in pr.plan.reasons  # F4 sees the mono mix: nothing to analyse, still red
