"""M1 grid-fit fixtures: accented click + tone buffers with a known tempo and downbeat offset, run through
the real pipeline (fake click models) to the ``capture.insert`` payload the device gets.

Never port 47823 (M1 rule): the app is built on its own port and the TestClient never opens a socket.
"""

from __future__ import annotations

import json
import math
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from f12_helpers import FAKES, SR, capture, events_for, pipeline, run_capture
from unit.api.helpers import config_for

PORT = 47911  # anything but 47823
BASE = f"http://127.0.0.1:{PORT}"
CLICK = 64
ROOT = Path(__file__).resolve().parents[4]
DEVICE_FIXTURE = ROOT / "device" / "test" / "lom" / "m1_events.json"


@dataclass(frozen=True)
class Case:
    name: str
    bpm: float
    region: tuple[float, float]
    beats_per_bar: int = 4
    first: float = 0.3  # first click (buffer seconds)
    accent_at: int = 2  # index of the first accented click: the downbeat offset
    seconds: float = 70.0
    green: bool = True  # expected BPM level green (-> cropped)
    octave: bool = False  # octave-only doubt: yellow, cropped on even bars (leader ruling)


CASES = [
    # 90 BPM is in the 68-97 octave band: yellow OCTAVE_AMBIGUOUS, cropped on even bars, "90 BPM (or 180)"
    Case("click_90", 90.0, (10.0, 50.0), green=False, octave=True),
    Case("click_100", 100.0, (10.0, 50.0)),
    Case("click_120", 120.0, (10.0, 50.0), accent_at=1),
    Case("click_174", 174.0, (10.0, 50.0), accent_at=3),
    Case("click_120_34", 120.0, (10.0, 50.0), beats_per_bar=3, accent_at=0),
    # 24 s of audio in all: AUDIO_SHORT -> never cropped
    Case("click_120_short", 120.0, (1.0, 23.0), seconds=24.0, green=False),
]


def accented(case: Case) -> tuple[np.ndarray, list[float], list[float]]:
    """Mono buffer (220 Hz bed + clicks, accent on each bar's downbeat). Returns (y, beats_s, downbeats_s)."""
    n = int(round(case.seconds * SR))
    t = np.arange(n) / SR
    y = 0.03 * np.sin(2 * np.pi * 220 * t)
    beats, downs = [], []
    k = 0
    while True:
        i = int(round((case.first + k * 60.0 / case.bpm) * SR))
        if i + CLICK > n:
            break
        down = k >= case.accent_at and (k - case.accent_at) % case.beats_per_bar == 0
        y[i : i + CLICK] += (0.9 if down else 0.45) * np.hanning(CLICK)
        beats.append(i / SR)
        if down:
            downs.append(i / SR)
        k += 1
    return y, beats, downs


def truth(case: Case) -> dict:
    """Expected grid in clip coordinates (clip.wav = the exact region)."""
    _, beats, downs = accented(case)
    r0 = int(round(case.region[0] * SR)) / SR
    clip_len = (int(round(case.region[1] * SR)) - int(round(case.region[0] * SR))) / SR
    anchor = min(d - r0 for d in downs if d >= r0)
    bar_s = case.beats_per_bar * 60.0 / case.bpm
    kmax = math.floor((clip_len - anchor + 1e-6) / bar_s)
    bars = 1 << (kmax.bit_length() - 1)
    return {
        "anchor_s": anchor,
        "clip_len_s": clip_len,
        "bar_s": bar_s,
        "bars": bars,
        "end_s": anchor + bars * bar_s,
        "beats_clip_s": [b - r0 for b in beats if r0 <= b <= r0 + clip_len],
    }


@contextmanager
def m1_client(home: Path, *, key: bool = False):
    from fastapi.testclient import TestClient

    from crate_capture.app import create_app

    cfg = config_for(home, port=PORT, features_key=key)
    pipe = pipeline(models_args={"accent_rel": 0.7})
    assert pipe.models == FAKES
    app = create_app(cfg, pipeline=pipe)
    with TestClient(app, base_url=BASE, raise_server_exceptions=False) as c:
        yield c


def run_case(client, case: Case) -> dict:
    """Capture -> analysis -> the ``capture.insert`` payload for this case."""
    y, _, _ = accented(case)
    meta, audio = capture(y, case.region, tracks=[(0.0, case.name)])
    body = run_capture(client, meta, audio)
    ev = [e for e in events_for(client) if e["capture_id"] == meta["capture_id"]]
    assert len(ev) == 1, body
    return {"body": body, "payload": ev[0]["payload"]}


def device_fixture(payloads: dict[str, dict]) -> dict:
    """What the device test replays: the warp/name/level part of each payload + the truth (paths fixed)."""
    out = {}
    for name, p in payloads.items():
        case = next(c for c in CASES if c.name == name)
        tr = truth(case)
        fields = ("track_name", "clip_name", "level", "color_rgb", "reasons", "warp", "clip_len_s")
        keep = {k: p[k] for k in fields}
        keep |= {"calibrating": True, "audit": False, "result_ref": f"m1/{name}.json"}
        keep["clip_path"] = f"/m1/{name}/clip.wav"
        out[name] = {
            "bpm": case.bpm,
            "beats_per_bar": case.beats_per_bar,
            "truth": {k: tr[k] for k in ("anchor_s", "clip_len_s", "bars", "end_s")},
            "payload": keep,
        }
    return out


def dump(fixture: dict) -> str:
    return json.dumps(fixture, indent=2, sort_keys=True) + "\n"
