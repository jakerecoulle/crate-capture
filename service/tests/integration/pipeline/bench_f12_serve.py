"""F12 bench on a real ``crate-capture serve`` (not collected by pytest): T90 latency, T91/T94 RSS.

    cd service
    uv run --frozen python tests/integration/pipeline/bench_f12_serve.py \
        ~/Dev/crate-capture-data/giantsteps_key 20

Each 180 s buffer = preview i (120 s) + the first 60 s of preview i+1, with a timeline change at 120 s
(a real two-track ring buffer); region = 30-90 s of track i. Measures upload -> insert event over HTTP,
and samples the RSS of the service process and of its analysis child with ``ps`` every 0.1 s.
"""

from __future__ import annotations

import io
import json
import os
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


def rss_mb(pid: int) -> float:
    out = subprocess.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return int(out) / 1024 if out else 0.0


def children(pid: int) -> list[int]:
    out = subprocess.run(["pgrep", "-P", str(pid)], capture_output=True, text=True).stdout.split()
    return [int(x) for x in out]


def load(mp3: Path) -> np.ndarray:
    from crate_capture.audio.io import resample

    y, sr = sf.read(str(mp3), dtype="float32", always_2d=True)
    ch = [resample(y[:, i], sr, 48000) for i in range(min(2, y.shape[1]))]
    return np.stack(ch * (2 // len(ch)), axis=1)


def main(root: Path, n: int) -> None:
    from unit.api.helpers import meta_for, uuid7

    mp3s = [p for p in sorted((root / "audio").glob("*.mp3"))]
    home = Path(tempfile.mkdtemp(prefix="f12serve"))
    from crate_capture.estimators.fetch import default_models_dir

    models = home / "Library" / "Application Support" / "crate-capture" / "models"
    models.parent.mkdir(parents=True)
    models.symlink_to(default_models_dir())  # the temp HOME reuses the fetched weights (read-only)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    env = os.environ | {"HOME": str(home), "CRATE_CAPTURE_PORT": str(port)}
    proc = subprocess.Popen(
        [sys.executable, "-m", "crate_capture.cli", "serve"],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    base = f"http://127.0.0.1:{port}"
    peak = {"parent": 0.0, "child": 0.0}
    stop = threading.Event()

    def sample() -> None:
        while not stop.is_set():
            peak["parent"] = max(peak["parent"], rss_mb(proc.pid))
            for c in children(proc.pid):
                peak["child"] = max(peak["child"], rss_mb(c))
            time.sleep(0.1)

    try:
        while True:
            try:
                if httpx.get(base + "/v1/ready", timeout=1).status_code == 200:
                    break
            except httpx.TransportError:
                pass
            time.sleep(0.2)
        idle_parent = rss_mb(proc.pid)
        threading.Thread(target=sample, daemon=True).start()
        lat, levels = [], []
        i = 0
        while len(lat) < n and i + 1 < len(mp3s):
            a, b = load(mp3s[i]), load(mp3s[i + 1])
            i += 2
            if len(a) < 120 * 48000 or len(b) < 60 * 48000:
                continue
            y = np.concatenate([a[: 120 * 48000], b[: 60 * 48000]])
            buf = io.BytesIO()
            sf.write(buf, y, 48000, subtype="PCM_24", format="WAV")
            audio = buf.getvalue()
            meta = meta_for(audio, frames=len(y), rate=48000, channels=2, region=(30 * 48000, 90 * 48000))
            meta["capture_id"] = uuid7()
            meta["timeline"] = [
                {"frame": 0, "kind": "track", "youtube_id": "A" + str(i), "title": "a", "artist": "x"},
                {
                    "frame": 120 * 48000,
                    "kind": "track",
                    "youtube_id": "B" + str(i),
                    "title": "b",
                    "artist": "y",
                },
            ]
            files = {
                "meta": (None, json.dumps(meta), "application/json"),
                "audio": ("b.wav", audio, "audio/wav"),
            }
            t0 = time.monotonic()
            r = httpx.post(base + "/v1/captures", files=files, timeout=60)
            assert r.status_code == 202, r.text
            while True:
                body = httpx.get(f"{base}/v1/captures/{meta['capture_id']}", timeout=10).json()
                if body["state"] == "delivering":
                    break
                time.sleep(0.05)
            lat.append(time.monotonic() - t0)
            levels.append(body["level"])
            print(
                json.dumps(
                    {"s": round(lat[-1], 2), "level": body["level"], "mb": round(len(audio) / 1e6, 1)}
                ),
                flush=True,
            )
        ev = httpx.get(
            base + "/v1/events",
            params={"role": "inserter", "instance": str(uuid.uuid4()), "after": 0, "timeout": 0},
            timeout=10,
        ).json()["events"]
        stop.set()
        lat.sort()
        print(
            "SUMMARY "
            + json.dumps(
                {
                    "n": len(lat),
                    "p50_s": round(statistics.median(lat), 2),
                    "p95_s": round(lat[int(round(0.95 * (len(lat) - 1)))], 2),
                    "max_s": round(lat[-1], 2),
                    "events": len(ev),
                    "levels": {lv: levels.count(lv) for lv in ("green", "yellow", "red")},
                    "parent_idle_rss_mb": round(idle_parent),
                    "parent_peak_rss_mb": round(peak["parent"]),
                    "child_peak_rss_mb": round(peak["child"]),
                }
            ),
            flush=True,
        )
    finally:
        stop.set()
        proc.terminate()
        proc.wait(15)


if __name__ == "__main__":
    main(Path(sys.argv[1]).expanduser(), int(sys.argv[2]) if len(sys.argv) > 2 else 20)
