"""Frame-exact clip cut (spec §4.1, F7): ``clip.wav`` = buffer frames ``[in_frame, out_frame)``.

R1: Live must get exactly the audio the analyser measured, so the cut never converts anything.
PCM is copied as int32 (libsndfile left-aligns 16/24-bit into int32 and writes it back unchanged),
float32 as float32. Rate, channels and subtype are kept. The written file is read back and its
sample hash compared before it is renamed into place.
"""

from __future__ import annotations

import hashlib
import logging
import numbers
import os
import secrets
from dataclasses import dataclass
from os import PathLike
from pathlib import Path

import numpy as np
import soundfile as sf

from crate_capture.audio.io import UnsupportedAudio

log = logging.getLogger(__name__)

BLOCK_FRAMES = 1 << 16
_DTYPE = {"PCM_16": "int32", "PCM_24": "int32", "PCM_32": "int32", "FLOAT": "float32"}
"""Subtypes a capture may have (F6 ruling A3: s16, s24, float32; s32 is exact too) -> lossless read dtype."""


class CutError(ValueError):
    """The region does not fit the buffer, the buffer is truncated, or the result did not verify."""


@dataclass(frozen=True)
class ClipInfo:
    path: Path
    frames: int
    sr: int
    channels: int
    subtype: str
    sha256: str
    """sha256 of the decoded sample stream (dtype bytes, little-endian), not of the file."""
    peak: float
    """max |sample| over every channel of the region, 0..1 (0 exactly iff all samples are 0)."""

    @property
    def duration_s(self) -> float:
        return self.frames / self.sr


def _open(path: str | PathLike[str]) -> sf.SoundFile:
    try:
        f = sf.SoundFile(str(path))
    except FileNotFoundError as e:
        raise UnsupportedAudio(f"not found: {path}") from e
    except Exception as e:  # LibsndfileError, RuntimeError, OSError
        raise UnsupportedAudio(f"unreadable audio: {path}: {e}") from e
    if f.format not in ("WAV", "WAVEX") or f.subtype not in _DTYPE:
        f.close()
        raise UnsupportedAudio(f"{f.format}/{f.subtype} not accepted for a cut: {path}")
    return f


def _scale(dtype: str) -> float:
    return float(2**31) if dtype == "int32" else 1.0


def _stream(f: sf.SoundFile, start: int, n: int, dtype: str):
    """Yield exactly ``n`` frames from ``start`` in blocks; a short read is a CutError (truncated file)."""
    f.seek(start)
    left = n
    while left > 0:
        blk = f.read(min(BLOCK_FRAMES, left), dtype=dtype, always_2d=True)
        if blk.shape[0] == 0:
            raise CutError(f"short read: {n - left} of {n} frames (truncated buffer?)")
        left -= blk.shape[0]
        yield np.ascontiguousarray(blk)


def _digest(path: Path, dtype: str) -> tuple[str, int, int, int, str]:
    """(sample sha256, frames, rate, channels, subtype) of a WAV."""
    h = hashlib.sha256()
    with _open(path) as f:
        frames = 0
        for blk in _stream(f, 0, f.frames, dtype):
            h.update(_le(blk))
            frames += blk.shape[0]
        return h.hexdigest(), frames, f.samplerate, f.channels, f.subtype


def _le(blk: np.ndarray) -> bytes:
    return blk.astype(blk.dtype.newbyteorder("<"), copy=False).tobytes()


def _fsync_dir(d: Path) -> None:
    try:
        fd = os.open(d, os.O_RDONLY)
    except OSError:  # pragma: no cover - platforms without directory fds
        return
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def cut_clip(
    buffer_path: str | PathLike[str], in_frame: int, out_frame: int, dest_path: str | PathLike[str]
) -> ClipInfo:
    """Write ``dest_path`` = buffer frames ``[in_frame, out_frame)``, bit-exact. Never clamps.

    An existing ``dest_path`` with the same samples is reused; a different one is replaced (WARNING).
    Atomic: unique tmp file + fsync + rename + directory fsync.
    """
    if any(isinstance(v, bool) or not isinstance(v, numbers.Integral) for v in (in_frame, out_frame)):
        raise CutError(f"frames must be integers, got {in_frame!r}, {out_frame!r}")
    in_frame, out_frame = int(in_frame), int(out_frame)
    dest = Path(dest_path)
    with _open(buffer_path) as src:
        if not (0 <= in_frame < out_frame <= src.frames):
            raise CutError(f"region [{in_frame}, {out_frame}) outside buffer of {src.frames} frames")
        dtype = _DTYPE[src.subtype]
        sr, ch, subtype, fmt = src.samplerate, src.channels, src.subtype, src.format
        n = out_frame - in_frame
        h = hashlib.sha256()
        pk = 0.0
        tmp = dest.with_name(f".{dest.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            with sf.SoundFile(str(tmp), "w", samplerate=sr, channels=ch, subtype=subtype, format=fmt) as out:
                for blk in _stream(src, in_frame, n, dtype):
                    h.update(_le(blk))
                    if blk.size:
                        x = np.abs(blk.astype(np.float64))
                        if not np.isfinite(x).all():  # NaN/Inf in a float buffer: not silent
                            pk = max(pk, _scale(dtype))
                        else:
                            pk = max(pk, float(x.max()))
                    out.write(blk)
            want = h.hexdigest()
            if dest.exists():
                try:
                    if _digest(dest, dtype) == (want, n, sr, ch, subtype):
                        tmp.unlink()
                        return ClipInfo(dest, n, sr, ch, subtype, want, min(1.0, pk / _scale(dtype)))
                except (UnsupportedAudio, CutError):
                    pass
                log.warning("existing clip differs from the region; replacing it", extra={"path": str(dest)})
            if _digest(tmp, dtype) != (want, n, sr, ch, subtype):
                raise CutError(f"cut did not verify: {tmp}")
            with open(tmp, "rb+") as fh:
                os.fsync(fh.fileno())
            os.replace(tmp, dest)
            _fsync_dir(dest.parent)
        finally:
            if tmp.exists():
                tmp.unlink()
    return ClipInfo(dest, n, sr, ch, subtype, want, min(1.0, pk / _scale(dtype)))
