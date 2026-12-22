"""F6 test helpers: WAV + capture-meta builders, a fake clock, a fake device, multipart upload."""

from __future__ import annotations

import hashlib
import json
import os
import struct
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from crate_capture.app import create_app
from crate_capture.config import Config, load_config

BASE = "http://127.0.0.1:47823"
EXT_ORIGIN = "chrome-extension://kgbhjcpfldnmldjocipmbjbfhdpebhef"


class FakeClock:
    def __init__(self, t: float = 1_800_000_000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, s: float) -> None:
        self.t += s


def uuid7() -> str:
    r = os.urandom(10).hex()
    h = f"{int(time.time() * 1000):012x}7{r[:3]}{'89ab'[int(r[3], 16) % 4]}{r[4:19]}"
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"


def pcm_bytes(frames: int, channels: int, bits: int = 24, seed: int = 0, silent: bool = False) -> bytes:
    if silent:
        return b"\x00" * (frames * channels * bits // 8)
    rng = np.random.default_rng(seed)
    if bits == 32:
        return (rng.uniform(-0.5, 0.5, frames * channels)).astype("<f4").tobytes()
    lim = 2 ** (bits - 1) - 1
    x = rng.integers(-lim // 2, lim // 2, frames * channels, dtype=np.int32)
    if bits == 16:
        return x.astype("<i2").tobytes()
    b = x.astype("<i4").tobytes()
    return b"".join(b[i : i + 3] for i in range(0, len(b), 4))


def wav(
    frames: int = 48000,
    rate: int = 48000,
    channels: int = 2,
    bits: int = 24,
    *,
    tag: int | None = None,
    extensible: bool = False,
    seed: int = 0,
    silent: bool = False,
    data: bytes | None = None,
) -> bytes:
    tag = tag if tag is not None else (3 if bits == 32 else 1)
    block = channels * bits // 8
    if extensible:
        guid_tail = b"\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
        fmt = struct.pack("<HHIIHH", 0xFFFE, channels, rate, rate * block, block, bits)
        fmt += struct.pack("<HHI", 22, bits, 3 if channels == 2 else 4) + struct.pack("<H", tag) + guid_tail
    else:
        fmt = struct.pack("<HHIIHH", tag, channels, rate, rate * block, block, bits)
    body = data if data is not None else pcm_bytes(frames, channels, bits, seed, silent)
    return (
        b"RIFF"
        + struct.pack("<I", 4 + 8 + len(fmt) + 8 + len(body))
        + b"WAVE"
        + b"fmt "
        + struct.pack("<I", len(fmt))
        + fmt
        + b"data"
        + struct.pack("<I", len(body))
        + body
    )


def meta_for(
    audio: bytes,
    *,
    frames: int | None = None,
    rate: int = 48000,
    channels: int = 2,
    capture_id: str | None = None,
    region: tuple[int, int] | None = None,
    peak: float | None = 0.5,
    samplette: dict | None = None,
    **extra: object,
) -> dict:
    if frames is None:
        frames = (len(audio) - 44) // (channels * 3)
    region = region or (frames // 4, frames // 2)
    m: dict = {
        "schema": "capture-meta/1",
        "capture_id": capture_id or uuid7(),
        "captured_at": "2026-12-21T10:00:00Z",
        "client": {"name": "extension", "version": "0.1.0"},
        "audio": {
            "sha256": hashlib.sha256(audio).hexdigest(),
            "sample_rate": rate,
            "channels": channels,
            "format": "pcm_s24le",
            "frames": frames,
        },
        "region": {"in_frame": region[0], "out_frame": region[1], "marked_with": "hotkey"},
        "timeline": [{"frame": 0, "kind": "track", "youtube_id": "abc", "title": "Song", "artist": "Artist"}],
        "capture_health": {
            "dropped_quanta": 0,
            "buffer_filled_s": round(frames / rate, 3),
            "playback_rate": None,
            "peak": peak,
            "tab_muted": False,
            "buffer_start_frame": 0,
            "clamped_start": False,
        },
        "samplette": samplette,
    }
    m.update(extra)
    return m


def upload(client: TestClient, meta: dict | bytes | None, audio: bytes | None, **headers: str):
    files = {}
    if meta is not None:
        files["meta"] = (None, meta if isinstance(meta, bytes) else json.dumps(meta), "application/json")
    if audio is not None:
        files["audio"] = ("buffer.wav", audio, "audio/wav")
    return client.post("/v1/captures", files=files, headers=headers)


def config_for(home: Path, **overrides: object) -> Config:
    cfg = load_config({"HOME": str(home)})
    from dataclasses import replace

    return replace(cfg, **({"disk_min_bytes": 0} | overrides))


@contextmanager
def make_client(
    home: Path, *, clock=None, pipeline=None, cfg: Config | None = None, **kw
) -> Iterator[TestClient]:
    from .stub_pipeline import StubPipeline

    cfg = cfg or config_for(home)
    # F6 tests run on the stub (no analysis child); F12 tests pass AnalysisPipeline explicitly.
    app = create_app(cfg, clock=clock, pipeline=pipeline if pipeline is not None else StubPipeline(), **kw)
    with TestClient(app, base_url=BASE, raise_server_exceptions=False) as c:
        yield c


def wait_state(client: TestClient, capture_id: str, state: str, timeout: float = 5.0) -> dict:
    deadline = time.monotonic() + timeout
    while True:
        r = client.get(f"/v1/captures/{capture_id}")
        body = r.json()
        if r.status_code == 200 and body["state"] == state:
            return body
        if time.monotonic() > deadline:
            raise AssertionError(f"capture {capture_id} not {state}: {body}")
        time.sleep(0.01)


class IdlePipeline:
    """A pipeline that never picks anything up: captures stay ``received``."""

    name = "idle"

    def start(self, ctx) -> None: ...
    def stop(self) -> None: ...
    def kick(self) -> None: ...
    def checks(self) -> dict:
        return {"models": (True, "idle"), "worker": (True, "idle")}


class Device:
    """A fake M4L device: polls and acks like F8 will."""

    def __init__(self, client: TestClient, instance: str | None = None, role: str = "inserter"):
        self.client, self.instance, self.role = client, instance or str(uuid.uuid4()), role

    def poll(self, after: int = 0, timeout: float = 0) -> dict:
        r = self.client.get(
            "/v1/events",
            params={"role": self.role, "instance": self.instance, "after": after, "timeout": timeout},
        )
        assert r.status_code == 200, r.text
        return r.json()

    def ack(self, seq: int, status: str = "inserted", **extra):
        body = {"instance": self.instance, "status": status, **extra}
        if status == "failed" and "error" not in body:
            body["error"] = {"code": "CLIP_CREATE_FAILED", "message": "boom"}
        return self.client.post(f"/v1/events/{seq}/ack", json=body)


def post_ok(client: TestClient, **kw) -> tuple[str, bytes, dict]:
    audio = wav(**{k: v for k, v in kw.items() if k in ("frames", "rate", "channels", "seed", "silent")})
    meta = meta_for(
        audio,
        frames=kw.get("frames", 48000),
        rate=kw.get("rate", 48000),
        channels=kw.get("channels", 2),
        **{k: v for k, v in kw.items() if k in ("peak", "samplette", "region", "capture_id")},
    )
    r = upload(client, meta, audio)
    assert r.status_code == 202, r.text
    return meta["capture_id"], audio, meta
