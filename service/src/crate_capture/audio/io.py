"""Decode audio once, in one place (spec §4.2 "Decode").

soundfile -> mono float32 -> soxr resample per model. torchaudio I/O is never used (it needs
torchcodec on torchaudio >= 2.9 and would decode a second time).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from os import PathLike

import numpy as np
import soundfile as sf
import soxr

log = logging.getLogger(__name__)

WAV_ONLY: frozenset[str] = frozenset({"WAV", "WAVEX"})
"""Captures are PCM WAV (`capture-meta` `pcm_s24le`); anything else is a 415 upstream."""
LOSSLESS: frozenset[str] = frozenset({"WAV", "WAVEX", "AIFF", "FLAC"})
ANY_SNDFILE: frozenset[str] | None = None
"""Whatever libsndfile decodes (adds MP3/OGG). For tools and Live-clip analysis, not captures."""

FRAME_S = 0.05
SILENCE_DBFS = -50.0


class UnsupportedAudio(ValueError):
    """The file is missing, unreadable, corrupt, empty or of a format we do not accept."""


@dataclass(frozen=True)
class Audio:
    samples: np.ndarray  # float32 mono, shape (n,)
    sr: int
    channels: int
    nonfinite: int = 0  # NaN/Inf samples replaced by 0

    @property
    def duration_s(self) -> float:
        return len(self.samples) / self.sr if self.sr else 0.0


def to_mono(y: np.ndarray) -> np.ndarray:
    """(n,) or (n, ch) -> float32 (n,). Plain channel mean: a silent channel halves the level only."""
    y = np.asarray(y)
    if np.issubdtype(y.dtype, np.signedinteger):  # raw PCM ints: scale to [-1, 1)
        y = y.astype(np.float64) / float(-np.iinfo(y.dtype).min)
    elif not np.issubdtype(y.dtype, np.floating):
        raise ValueError(f"audio must be float or integer PCM, got {y.dtype}")
    if y.ndim == 2:
        y = y.mean(axis=1)
    elif y.ndim != 1:
        raise ValueError(f"expected 1-D or 2-D audio, got shape {y.shape}")
    return np.ascontiguousarray(y, dtype=np.float32)


def sanitize(y: np.ndarray) -> tuple[np.ndarray, int]:
    """Replace NaN/Inf with 0. Returns (clean, count)."""
    bad = ~np.isfinite(y)
    n = int(bad.sum())
    if n:
        y = np.where(bad, 0.0, y).astype(np.float32)
    return y, n


def load_audio(path: str | PathLike[str], formats: frozenset[str] | None = WAV_ONLY) -> Audio:
    """Decode ``path`` to float32 mono at its native rate.

    Raises ``UnsupportedAudio`` (never a raw soundfile/OS error) for missing, empty, corrupt or
    non-accepted files. NaN/Inf samples are replaced by 0 and counted (logged).
    """
    try:
        info = sf.info(str(path))
    except FileNotFoundError as e:
        raise UnsupportedAudio(f"not found: {path}") from e
    except Exception as e:  # LibsndfileError, RuntimeError, OSError
        raise UnsupportedAudio(f"unreadable audio: {path}: {e}") from e
    if formats is not None and info.format not in formats:
        raise UnsupportedAudio(f"format {info.format} not accepted (want {sorted(formats)}): {path}")
    if info.frames <= 0 or info.samplerate <= 0:
        raise UnsupportedAudio(f"empty audio: {path}")
    try:
        y, sr = sf.read(str(path), dtype="float32", always_2d=True)
    except Exception as e:
        raise UnsupportedAudio(f"corrupt audio: {path}: {e}") from e
    if y.shape[0] == 0:
        raise UnsupportedAudio(f"empty audio: {path}")
    mono, bad = sanitize(to_mono(y))
    if bad:
        log.warning("audio had non-finite samples", extra={"path": str(path), "count": bad})
    return Audio(samples=mono, sr=int(sr), channels=int(y.shape[1]), nonfinite=bad)


def resample(y: np.ndarray, sr: int, target_sr: int) -> np.ndarray:
    """soxr (HQ) resample of mono float32. Identity when rates match."""
    y = np.ascontiguousarray(y, dtype=np.float32)
    if sr == target_sr or len(y) == 0:
        return y
    return np.ascontiguousarray(soxr.resample(y, sr, target_sr), dtype=np.float32)


def peak(y: np.ndarray) -> float:
    return float(np.max(np.abs(y))) if len(y) else 0.0


def frame_dbfs(y: np.ndarray, sr: int, frame_s: float = FRAME_S) -> np.ndarray:
    """RMS level in dBFS of consecutive non-overlapping frames (a partial last frame is dropped)."""
    n = int(round(frame_s * sr))
    k = len(y) // n if n > 0 else 0
    if k == 0:
        return np.zeros(0)
    fr = y[: k * n].astype(np.float64).reshape(k, n)
    rms = np.sqrt(np.mean(fr * fr, axis=1))
    with np.errstate(divide="ignore"):
        return 20.0 * np.log10(np.maximum(rms, 1e-12))


def active_seconds(y: np.ndarray, sr: int, dbfs: float = SILENCE_DBFS, frame_s: float = FRAME_S) -> float:
    """Seconds of ``y`` in 50 ms frames whose RMS is above ``dbfs`` (spec §4.1 step 5)."""
    return float(np.count_nonzero(frame_dbfs(y, sr, frame_s) > dbfs) * frame_s)
