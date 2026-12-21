"""The write-once capture library (spec §2): ``<library>/YYYY/MM/<capture_id>/``.

Files: ``buffer.wav`` (the whole ring buffer, byte-identical to the upload), ``meta.json`` (capture-meta as
received), ``clip.wav`` (the exact user region), ``analysis-<n>.json``.

Durability order for an upload (persist-before-ack, ruling A2):
tmp write (sha256 while streaming) -> checks -> fsync(file) -> rename -> fsync(dir) -> [DB commit] -> 202.
Uploads stream into ``<library>/.tmp`` (same filesystem: atomic rename); ``sweep_tmp`` clears it at start.

The OS calls go through module functions (``_fsync``, ``_rename``, ``_fsync_dir``) so fault-injection
tests can make each one fail or record the call order.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import shutil
import struct
import sys
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, BinaryIO

from .config import fault
from .logging import get_logger

log = get_logger("library")

TMP = ".tmp"

# --- OS hooks (monkeypatched by fault-injection tests) ---------------------------------------------------


def _sync_fd(fd: int) -> None:
    """On macOS ``fsync`` only reaches the drive's cache; ``F_FULLFSYNC`` reaches the platter/flash."""
    if sys.platform == "darwin":
        try:
            fcntl.fcntl(fd, fcntl.F_FULLFSYNC)
            return
        except OSError:
            pass  # not supported by this filesystem: fall back
    os.fsync(fd)


def _fsync(fd: int) -> None:
    _sync_fd(fd)


def _rename(src: Path, dst: Path) -> None:
    os.replace(src, dst)


def _fsync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        _sync_fd(fd)
    finally:
        os.close(fd)


def _free_bytes(path: Path) -> int:
    return shutil.disk_usage(path).free


# --- WAV header ------------------------------------------------------------------------------------------


class UnsupportedAudio(ValueError):
    """Not a WAV we can read (ruling A3: PCM s16/s24 or float32, mono/stereo, incl. EXTENSIBLE)."""


class AudioMismatch(ValueError):
    """A readable WAV whose bytes contradict themselves or the meta (sha, header, frame count)."""


@dataclass(frozen=True)
class WavInfo:
    format: str  # pcm_s16le | pcm_s24le | f32le
    sample_rate: int
    channels: int
    block_align: int
    frames: int
    data_offset: int
    data_size: int
    fmt_chunk: bytes  # raw "fmt " chunk body, copied verbatim into clip.wav

    @property
    def duration_s(self) -> float:
        return self.frames / self.sample_rate


_FORMATS = {(1, 16): "pcm_s16le", (1, 24): "pcm_s24le", (3, 32): "f32le"}


def wav_info(f: BinaryIO, file_size: int) -> WavInfo:
    f.seek(0)
    head = f.read(12)
    if len(head) < 12 or head[:4] != b"RIFF" or head[8:12] != b"WAVE":
        raise UnsupportedAudio("not a RIFF/WAVE file")
    pos = 12
    fmt: bytes | None = None
    while pos + 8 <= file_size:
        f.seek(pos)
        cid, size = struct.unpack("<4sI", f.read(8))
        body_at = pos + 8
        if cid == b"fmt ":
            if size < 16:
                raise UnsupportedAudio("fmt chunk too short")
            fmt = f.read(size)
            if len(fmt) < size:
                raise AudioMismatch("truncated fmt chunk")
        elif cid == b"data":
            if fmt is None:
                raise UnsupportedAudio("data chunk before fmt chunk")
            tag, channels, rate, _byte_rate, block_align, bits = struct.unpack("<HHIIHH", fmt[:16])
            if tag == 0xFFFE:
                if len(fmt) < 40:
                    raise UnsupportedAudio("short WAVE_FORMAT_EXTENSIBLE fmt chunk")
                tag = struct.unpack("<H", fmt[24:26])[0]
            kind = _FORMATS.get((tag, bits))
            if kind is None:
                raise UnsupportedAudio(f"unsupported WAV encoding (format tag {tag}, {bits} bits)")
            if channels not in (1, 2):
                raise UnsupportedAudio(f"{channels} channels (1 or 2 supported)")
            if block_align != channels * bits // 8 or rate <= 0:
                raise AudioMismatch("inconsistent fmt chunk (block_align/sample rate)")
            if body_at + size > file_size:
                raise AudioMismatch(f"data chunk says {size} bytes, file has {file_size - body_at}")
            if size % block_align:
                raise AudioMismatch("data chunk is not a whole number of frames")
            return WavInfo(kind, rate, channels, block_align, size // block_align, body_at, size, fmt)
        pos = body_at + size + (size & 1)
    raise UnsupportedAudio("no data chunk")


def wav_header(fmt_chunk: bytes, data_size: int) -> bytes:
    riff_size = 4 + (8 + len(fmt_chunk)) + (8 + data_size)
    return (
        b"RIFF"
        + struct.pack("<I", riff_size)
        + b"WAVE"
        + b"fmt "
        + struct.pack("<I", len(fmt_chunk))
        + fmt_chunk
        + b"data"
        + struct.pack("<I", data_size)
    )


# --- Library ---------------------------------------------------------------------------------------------


class TooLarge(ValueError):
    pass


class Upload:
    """An audio part being streamed into ``.tmp`` with its sha256 and size."""

    def __init__(self, tmp_dir: Path, max_bytes: int):
        self.path = tmp_dir / f"{uuid.uuid4().hex}.part"
        self._f = open(self.path, "xb")  # noqa: SIM115
        self._sha = hashlib.sha256()
        self.size = 0
        self.max_bytes = max_bytes
        self._faulted = False

    def write(self, data: bytes) -> None:
        self.size += len(data)
        if self.size > self.max_bytes:
            raise TooLarge(f"audio exceeds {self.max_bytes} bytes")
        self._f.write(data)
        self._sha.update(data)
        if not self._faulted and self.size >= 1024 * 1024:
            self._faulted = True
            self._f.flush()
            fault("upload_mid")

    @property
    def sha256(self) -> str:
        return self._sha.hexdigest()

    def info(self) -> WavInfo:
        self._f.flush()
        with open(self.path, "rb") as f:
            return wav_info(f, self.size)

    def sync_and_close(self) -> None:
        self._f.flush()
        _fsync(self._f.fileno())
        self._f.close()

    def discard(self) -> None:
        try:
            self._f.close()
        except OSError:
            pass
        self.path.unlink(missing_ok=True)


class Library:
    def __init__(self, root: Path):
        self.root = root
        self.tmp_dir = root / TMP

    def ensure(self) -> None:
        self.tmp_dir.mkdir(parents=True, exist_ok=True)

    def sweep_tmp(self, min_age_s: float = 0.0) -> int:
        """Delete leftover partial uploads (a crash mid-upload). Returns how many were removed."""
        if not self.tmp_dir.is_dir():
            return 0
        n = 0
        cutoff = time.time() - min_age_s
        for p in self.tmp_dir.iterdir():
            try:
                if p.is_file() and p.stat().st_mtime <= cutoff:
                    p.unlink()
                    n += 1
            except FileNotFoundError:
                continue
        if n:
            log.warning("swept partial uploads", extra={"count": n})
        return n

    def free_bytes(self) -> int:
        return _free_bytes(self.root if self.root.exists() else self.root.parent)

    def writable(self) -> bool:
        return self.tmp_dir.is_dir() and os.access(self.tmp_dir, os.W_OK)

    def new_upload(self, max_bytes: int) -> Upload:
        self.ensure()
        return Upload(self.tmp_dir, max_bytes)

    def capture_dir(self, capture_id: str, captured_at: str) -> Path:
        dt = datetime.fromisoformat(captured_at.replace("Z", "+00:00")).astimezone(UTC)
        return self.root / f"{dt.year:04d}" / f"{dt.month:02d}" / capture_id

    def place_buffer(self, upload: Upload, cdir: Path) -> Path:
        """rename tmp -> ``cdir/buffer.wav`` and fsync the folder. Replaces a row-less leftover (crash between
        rename and DB commit, test plan C03): the caller has checked that no DB row owns it."""
        created = []
        p = cdir
        while not p.exists():
            created.append(p)
            p = p.parent
        cdir.mkdir(parents=True, exist_ok=True)
        dst = cdir / "buffer.wav"
        _rename(upload.path, dst)
        _fsync_dir(cdir)
        for d in created:  # review S2: persist the new folders' own entries (<id>, MM, YYYY)
            _fsync_dir(d.parent)
        return dst

    def write_bytes_atomic(self, dst: Path, data: bytes, *, overwrite: bool = False) -> None:
        """tmp in the same folder -> fsync -> rename -> fsync folder. Write-once unless ``overwrite``."""
        if dst.exists() and not overwrite:
            raise FileExistsError(dst)
        dst.parent.mkdir(parents=True, exist_ok=True)
        tmp = dst.parent / f".{dst.name}.{uuid.uuid4().hex}.part"
        try:
            with open(tmp, "xb") as f:
                f.write(data)
                f.flush()
                _fsync(f.fileno())
            _rename(tmp, dst)
        finally:
            tmp.unlink(missing_ok=True)
        _fsync_dir(dst.parent)

    def write_json(self, dst: Path, obj: Any, *, overwrite: bool = False) -> None:
        data = json.dumps(obj, ensure_ascii=False, indent=1).encode()
        self.write_bytes_atomic(dst, data, overwrite=overwrite)

    def write_region(self, buffer: Path, in_frame: int, out_frame: int, dst: Path) -> float:
        """Write ``dst`` (``clip.wav``) = frames ``[in_frame, out_frame)`` of ``buffer``, byte-exact, same
        encoding. The stub's own slicer (ruling A1); F12 switches to F7's cut.py. Returns seconds."""
        size = buffer.stat().st_size
        with open(buffer, "rb") as f:
            info = wav_info(f, size)
            if not 0 <= in_frame < out_frame <= info.frames:
                raise AudioMismatch(f"region [{in_frame}, {out_frame}) outside 0..{info.frames}")
            n = (out_frame - in_frame) * info.block_align
            f.seek(info.data_offset + in_frame * info.block_align)
            body = f.read(n)
        if len(body) != n:
            raise AudioMismatch("buffer shorter than its header says")
        self.write_bytes_atomic(dst, wav_header(info.fmt_chunk, n) + body, overwrite=True)
        return (out_frame - in_frame) / info.sample_rate

    def remove_placed(self, cdir: Path) -> None:
        """Undo :meth:`place_buffer` after a failed DB commit (no row owns these files)."""
        for name in ("buffer.wav", "meta.json"):
            (cdir / name).unlink(missing_ok=True)
        try:
            cdir.rmdir()
        except OSError:
            pass
