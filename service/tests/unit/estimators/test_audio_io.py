"""audio/io.py: decode, mono, resample, active seconds (F4-I*)."""

import subprocess
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from crate_capture.audio import io

SERVICE = Path(__file__).resolve().parents[3]


def _tone(sr, secs=1.0, ch=2, amp=0.5):
    t = np.arange(int(sr * secs)) / sr
    y = amp * np.sin(2 * np.pi * 440 * t)
    return np.stack([y] * ch, axis=1) if ch > 1 else y


@pytest.mark.parametrize("sr", [44100, 48000, 96000])
@pytest.mark.parametrize("ch", [1, 2])
@pytest.mark.parametrize("subtype", ["PCM_24", "PCM_16"])
def test_reads_pcm(tmp_path, sr, ch, subtype):
    p = tmp_path / "a.wav"
    sf.write(p, _tone(sr, 1.0, ch), sr, subtype=subtype)
    a = io.load_audio(p)
    assert a.sr == sr and a.channels == ch and a.samples.dtype == np.float32 and a.samples.ndim == 1
    assert len(a.samples) == sr
    assert np.max(np.abs(a.samples)) == pytest.approx(0.5, abs=1e-3)


def test_resample_length_exact():
    y = _tone(48000, 3.0, 1).astype(np.float32)
    r = io.resample(y, 48000, 22050)
    assert abs(len(r) - 3.0 * 22050) <= 1
    assert io.resample(y, 48000, 48000) is not None and len(io.resample(y, 48000, 48000)) == len(y)


@pytest.mark.parametrize(
    "content",
    [b"", b"RIFF\x00\x00\x00\x00WAVEfmt ", b"this is not audio at all" * 10],
    ids=["zero-byte", "truncated-header", "text"],
)
def test_corrupt_rejected(tmp_path, content):
    p = tmp_path / "bad.wav"
    p.write_bytes(content)
    with pytest.raises(io.UnsupportedAudio):
        io.load_audio(p)


def test_truncated_data_does_not_crash(tmp_path):
    p = tmp_path / "t.wav"
    sf.write(p, _tone(44100, 2.0, 2), 44100, subtype="PCM_24")
    raw = p.read_bytes()
    p.write_bytes(raw[: len(raw) // 2])
    try:
        a = io.load_audio(p)
        assert len(a.samples) > 0
    except io.UnsupportedAudio:
        pass


def test_missing_file(tmp_path):
    with pytest.raises(io.UnsupportedAudio):
        io.load_audio(tmp_path / "nope.wav")


@pytest.mark.parametrize("fmt,ext", [("FLAC", "flac"), ("AIFF", "aiff")])
def test_non_wav_rejected_by_default_but_allowed_when_asked(tmp_path, fmt, ext):
    p = tmp_path / f"a.{ext}"
    sf.write(p, _tone(44100, 0.5, 2), 44100, format=fmt, subtype="PCM_16")
    with pytest.raises(io.UnsupportedAudio):
        io.load_audio(p)
    assert io.load_audio(p, formats=io.LOSSLESS).sr == 44100


def test_nan_inf_sanitized(tmp_path):
    p = tmp_path / "nan.wav"
    y = _tone(44100, 0.5, 1).astype(np.float32)
    y[100] = np.nan
    y[200] = np.inf
    sf.write(p, y, 44100, subtype="FLOAT")
    a = io.load_audio(p)
    assert a.nonfinite == 2 and np.all(np.isfinite(a.samples))


def test_non_ascii_path_with_spaces(tmp_path):
    p = tmp_path / "Beyoncé – déjà vu 01.wav"
    sf.write(p, _tone(44100, 0.5, 2), 44100, subtype="PCM_24")
    assert io.load_audio(p).channels == 2


def test_mono_mixdown_one_silent_channel_not_silent():
    y = np.zeros((44100, 2), dtype=np.float32)
    y[:, 0] = _tone(44100, 1.0, 1)
    m = io.to_mono(y)
    assert io.active_seconds(m, 44100) == pytest.approx(1.0)


def test_active_seconds_gate():
    sr = 44100
    loud = _tone(sr, 2.0, 1, amp=0.5)
    quiet = _tone(sr, 3.0, 1, amp=10 ** (-60 / 20))  # -60 dBFS peak, below -50
    y = np.concatenate([loud, quiet, np.zeros(sr)])
    assert io.active_seconds(y, sr) == pytest.approx(2.0)
    assert io.active_seconds(np.zeros(0), sr) == 0.0


def test_square_wave_full_scale_no_nan():
    y = np.sign(_tone(44100, 1.0, 1)).astype(np.float32) + 0.1  # DC offset + clipping
    assert np.isfinite(io.active_seconds(y, 44100)) and io.peak(y) > 1.0


def test_torchaudio_io_never_used():
    """F4-I05: no torchaudio.load/save anywhere in the service source (vendored S-KEY excepted, unused)."""
    out = subprocess.run(
        ["git", "grep", "-n", "-E", r"torchaudio\.(load|save)", "--", "src"],
        cwd=SERVICE, capture_output=True, text=True,
    )  # fmt: skip
    assert out.stdout.strip() == ""
