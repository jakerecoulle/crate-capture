"""F12 test helpers: click-track buffers with known beat times, capture upload, the real pipeline + fakes."""

from __future__ import annotations

import io
import json
import sys
import time
from contextlib import contextmanager
from pathlib import Path

import numpy as np
import soundfile as sf

TESTS = Path(__file__).resolve().parents[2]
if str(TESTS) not in sys.path:
    sys.path.insert(0, str(TESTS))

from unit.api.helpers import BASE, config_for, meta_for, uuid7  # noqa: E402

from crate_capture.app import create_app  # noqa: E402
from crate_capture.pipeline import AnalysisPipeline  # noqa: E402

FAKES = "crate_capture.worker.fakes:clicks"
SR = 48000
CLICK = 64  # samples of each click (hann)


def clicks(
    seconds: float,
    *,
    sr: int = SR,
    bpm: float = 120.0,
    first: float = 0.412,
    bed: float = 0.03,
    amp: float = 0.5,
    pieces: list[tuple[float, float | None]] | None = None,
) -> tuple[np.ndarray, list[float]]:
    """Mono float buffer: a quiet 220 Hz bed plus clicks; returns (samples, click onset times in seconds).

    ``pieces``: [(seconds, bpm | None)] concatenated (None = digital silence) instead of one piece."""
    pieces = pieces or [(seconds, bpm)]
    out, times, t0 = [], [], 0.0
    for dur, b in pieces:
        n = int(round(dur * sr))
        if b is None:
            out.append(np.zeros(n))
        else:
            t = np.arange(n) / sr
            y = bed * np.sin(2 * np.pi * 220 * t)
            period = 60.0 / b
            k = 0
            while True:
                s = (first if t0 == 0 else 0.0) + k * period
                i = int(round(s * sr))
                if i + CLICK > n:
                    break
                y[i : i + CLICK] += amp * np.hanning(CLICK)
                times.append(t0 + i / sr)
                k += 1
            out.append(y)
        t0 += n / sr
    return np.concatenate(out), times


def wav_bytes(y: np.ndarray, sr: int = SR, channels: int = 2) -> bytes:
    if y.ndim == 1 and channels > 1:
        y = np.stack([y] * channels, axis=1)
    buf = io.BytesIO()
    sf.write(buf, y, sr, subtype="PCM_24", format="WAV")
    return buf.getvalue()


def capture(
    y: np.ndarray,
    region_s: tuple[float, float],
    *,
    sr: int = SR,
    tracks: list[tuple[float, str | None]] | None = None,
    samplette: dict | None = None,
    health: dict | None = None,
    channels: int = 2,
) -> tuple[dict, bytes]:
    audio = wav_bytes(y, sr, channels)
    frames = len(y)
    region = (int(round(region_s[0] * sr)), int(round(region_s[1] * sr)))
    if samplette is not None:
        samplette = {"page_url": "https://samplette.io/", "scraper_version": 1, "warnings": []} | samplette
    meta = meta_for(audio, frames=frames, rate=sr, channels=channels, region=region, samplette=samplette)
    meta["capture_id"] = uuid7()
    if tracks is not None:
        meta["timeline"] = [
            {
                "frame": int(round(t * sr)),
                "kind": "track",
                "youtube_id": yt,
                "title": f"T-{yt}",
                "artist": "A",
            }
            for t, yt in tracks
        ]
    meta["capture_health"]["peak"] = float(np.max(np.abs(y))) if len(y) else 0.0
    meta["capture_health"].update(health or {})
    return meta, audio


def post(client, meta: dict, audio: bytes):
    files = {
        "meta": (None, json.dumps(meta), "application/json"),
        "audio": ("buffer.wav", audio, "audio/wav"),
    }
    return client.post("/v1/captures", files=files)


def wait_final(client, cid: str, timeout: float = 30.0) -> dict:
    """Wait until the capture left received/analyzing/analysis_failed."""
    deadline = time.monotonic() + timeout
    while True:
        body = client.get(f"/v1/captures/{cid}").json()
        if body.get("state") not in ("received", "analyzing", "analysis_failed"):
            return body
        if time.monotonic() > deadline:
            raise AssertionError(f"{cid} still {body.get('state')}: {body}")
        time.sleep(0.02)


def pipeline(**kw) -> AnalysisPipeline:
    args = kw.pop("models_args", {})
    base = dict(
        models=FAKES,
        models_args=args,
        retry_delay_s=0.01,
        boot_backoff_s=(0.05, 0.2),
        boot_timeout_s=60.0,
        nice=0,
    )
    return AnalysisPipeline(**(base | kw))


@contextmanager
def app_client(home: Path, pipe: AnalysisPipeline | None = None, cfg=None, **kw):
    from fastapi.testclient import TestClient

    pipe = pipe or pipeline()
    app = create_app(cfg or config_for(home), pipeline=pipe, **kw)
    with TestClient(app, base_url=BASE, raise_server_exceptions=False) as c:
        c.pipe = pipe  # type: ignore[attr-defined]
        yield c


def run_capture(client, meta: dict, audio: bytes, timeout: float = 30.0) -> dict:
    r = post(client, meta, audio)
    assert r.status_code == 202, r.text
    return wait_final(client, meta["capture_id"], timeout)


def events_for(client) -> list[dict]:
    """Every capture.insert in seq order, straight from the event log."""
    with client.app.state.ctx.store.read() as conn:
        rows = conn.execute(
            "SELECT seq, capture_id, payload FROM events WHERE type='capture.insert' ORDER BY seq"
        ).fetchall()
    return [{"seq": r[0], "capture_id": r[1], "payload": json.loads(r[2])} for r in rows]
