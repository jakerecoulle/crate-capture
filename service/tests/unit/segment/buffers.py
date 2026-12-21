"""Generated-buffer builder for F7 tests and assurance (test plan: ``make_buffer``).

Each piece is a tone at a distinct pitch, noise, silence or a click track, so any cut or boundary error
shows up as the wrong spectral peak. All frame arithmetic is in integer frames.
"""

from __future__ import annotations

import copy
from collections.abc import Sequence
from pathlib import Path

import numpy as np
import soundfile as sf

AMP = 0.1  # -20 dBFS peak, about -23 dBFS RMS: well above the -50 dBFS silence threshold

Piece = tuple[
    str, float, str
]  # (label, seconds, kind) kind: tone:<hz> | noise | silence | clicks:<bpm> | level:<dbfs>


def _piece(n: int, sr: int, kind: str, rng: np.random.Generator) -> np.ndarray:
    t = np.arange(n) / sr
    if kind == "silence":
        return np.zeros(n)
    if kind == "noise":
        return rng.uniform(-AMP, AMP, n)
    if kind.startswith("tone:"):
        return AMP * np.sin(2 * np.pi * float(kind[5:]) * t)
    if kind.startswith("level:"):  # white noise at an exact RMS level in dBFS
        rms = 10 ** (float(kind[6:]) / 20)
        x = rng.standard_normal(n)
        return x / np.sqrt(np.mean(x * x)) * rms
    if kind.startswith("clicks:"):
        period = int(round(60 / float(kind[7:]) * sr))
        y = np.zeros(n)
        for s in range(0, n, period):
            y[s : s + 64] = 0.5 * np.hanning(min(64, n - s))
        return y
    raise ValueError(kind)


def make_buffer(
    pieces: Sequence[Piece], sr: int = 48000, channels: int = 1, seed: int = 0
) -> tuple[np.ndarray, dict[str, tuple[int, int]]]:
    """Concatenate pieces. Returns (float64 samples ``(n,)`` or ``(n, ch)``, {label: (start, end) frames})."""
    rng = np.random.default_rng(seed)
    parts, spans, cur = [], {}, 0
    for label, dur, kind in pieces:
        n = int(round(dur * sr))
        parts.append(_piece(n, sr, kind, rng))
        spans[label] = (cur, cur + n)
        cur += n
    y = np.concatenate(parts) if parts else np.zeros(0)
    if channels > 1:
        y = np.stack([y] * channels, axis=1)
    return y, spans


def write_wav(path: Path, y: np.ndarray, sr: int, subtype: str = "PCM_24") -> Path:
    sf.write(str(path), y, sr, subtype=subtype, format="WAV")
    return path


def ramp_pcm24(n: int, channels: int = 2) -> np.ndarray:
    """Sentinel buffer: frame i holds i (mod 2^23) in channel 0 and -i in channel 1, as left-aligned int32."""
    i = np.arange(n, dtype=np.int64) % (1 << 23)
    cols = [i, -i] + [i ^ 0x5A5A5A] * (channels - 2)
    return (np.stack(cols[:channels], axis=1) << 8).astype(np.int32)


META = {
    "schema": "capture-meta/1",
    "capture_id": "01940000-0000-7000-8000-000000000000",
    "captured_at": "2026-12-21T10:00:00Z",
    "client": {"name": "extension", "version": "0.1.0"},
    "audio": {"sha256": "0" * 64, "sample_rate": 48000, "channels": 1, "format": "pcm_s24le", "frames": 1},
    "region": {"in_frame": 0, "out_frame": 1, "marked_with": "hotkey"},
    "timeline": [],
    "capture_health": {
        "dropped_quanta": 0,
        "buffer_filled_s": 0.0,
        "playback_rate": None,
        "peak": 0.5,
        "tab_muted": False,
        "buffer_start_frame": 0,
        "clamped_start": False,
    },
}


def make_meta(
    frames: int,
    sr: int,
    region_s: tuple[float, float] | None = None,
    *,
    region: tuple[int, int] | None = None,
    tracks: Sequence[tuple[float, str | None]] = (),
    bsf: int | None = 0,
    channels: int = 1,
    **health,
) -> dict:
    """capture-meta/1 for a buffer. ``tracks`` = [(buffer seconds, youtube_id)], stamped as ABSOLUTE frames
    (``buffer_start_frame + frame``) the way F3 does. ``bsf=None`` omits ``buffer_start_frame``."""
    m = copy.deepcopy(META)
    m["audio"].update(sample_rate=sr, frames=frames, channels=channels)
    if region is None:
        assert region_s is not None
        region = (int(round(region_s[0] * sr)), int(round(region_s[1] * sr)))
    m["region"].update(in_frame=region[0], out_frame=region[1])
    base = bsf or 0
    m["timeline"] = [
        {"frame": base + int(round(t * sr)), "kind": "track", "youtube_id": yt, "title": None, "artist": None}
        for t, yt in tracks
    ]
    m["capture_health"]["buffer_filled_s"] = frames / sr
    if bsf is None:
        del m["capture_health"]["buffer_start_frame"]
    else:
        m["capture_health"]["buffer_start_frame"] = bsf
    m["capture_health"].update(health)
    return m


def mono(y: np.ndarray) -> np.ndarray:
    return (y.mean(axis=1) if y.ndim == 2 else y).astype(np.float32)
