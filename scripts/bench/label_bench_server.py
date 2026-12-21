"""F17 bench: a real service on a free port with a tmp HOME and N synthetic analysed clips.

Usage (from service/): uv run --frozen python ../scripts/bench/label_bench_server.py <tmpdir> [n]
Prints one JSON line {"port", "clips": [...truth...]} then serves until killed. Never touches the user's
library or any Ableton folder: HOME is the tmp dir.
"""

from __future__ import annotations

import json
import math
import os
import socket
import struct
import sys
import uuid
from pathlib import Path

import numpy as np

SR = 44100


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def click_wav(bpm: float, tonic_hz: float, seconds: float = 12.0, anchor: float = 0.412) -> bytes:
    n = int(SR * seconds)
    t = np.arange(n) / SR
    x = 0.12 * np.sin(2 * math.pi * tonic_hz * t)
    p = 60 / bpm
    k = 0
    while anchor + k * p < seconds:
        i = int((anchor + k * p) * SR)
        m = min(n - i, int(0.03 * SR))
        env = np.exp(-np.arange(m) / (0.004 * SR))
        x[i : i + m] += (0.8 if k % 4 == 0 else 0.5) * env * np.sin(2 * math.pi * 2000 * np.arange(m) / SR)
        k += 1
    pcm = (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()
    fmt = struct.pack("<HHIIHH", 1, 1, SR, SR * 2, 2, 16)
    return b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVEfmt " + struct.pack("<I", 16) + fmt + b"data" + struct.pack("<I", len(pcm)) + pcm


def signals(bpm: float, key: str, es_key: str | None = None) -> dict:
    p = 60 / bpm
    return {
        "schema": "signals/1", "active_s": 79.0, "n_beats": 118, "t_bt": bpm, "t_es": bpm, "c_es": 3.5,
        "drift": 0.006, "ibi_cv": 0.012, "phase_jumps": 0,
        "downbeat": {"n": 29, "spacing_mode": 4, "spacing_share": 0.93, "anchor_s": 0.412, "beats_per_bar": 4},
        "sk_top": [[key, 0.41], ["F major", 0.22]], "sk_margin": 0.19, "sk_vote": 0.83,
        "es_key": [es_key or key, 0.74], "t_meta": None, "k_meta": None,
        "health": {"dropped_quanta": 0, "playback_rate": None, "timeline_present": True, "region_spans_tracks": False},
        "beats_clip_s": [0.412 + i * p for i in range(118)], "lsfit": {"period_s": p, "intercept_s": 0.412},
    }


def uuid_with(audit: bool) -> str:
    while True:
        u = str(uuid.UUID(int=uuid.uuid4().int & ~(0xF << 76) | (7 << 76)))
        if (int(u[-4:], 16) % 5 == 0) == audit:
            return u


# (shown bpm, true bpm, shown key, true key, audit, title)
PLAN = [
    (85.7, 171.4, "D minor", "D minor", False, "Octave case A"),
    (88.0, 88.0, "A minor", "A minor", False, "Octave band but right"),
    (120.0, 120.0, "C major", "C major", True, "Audit green"),
    (126.0, 126.0, "G minor", "Bb major", True, "Audit wrong key"),
    (90.0, 180.0, "E minor", "E minor", False, "Octave case B"),
    (110.0, 110.0, "F major", "F major", False, "Unlabelled green"),
    (124.0, 124.0, "D minor", "D minor", False, "<img src=x onerror=alert(1)>"),
    (78.0, 78.0, "Eb major", "Eb major", False, "Slow one"),
    (132.0, 132.0, "B minor", "B minor", True, "Audit green 2"),
    (94.0, 94.0, "A major", "F# minor", False, "Relative key"),
]


def main() -> int:
    tmp = Path(sys.argv[1]).resolve()
    n = int(sys.argv[2]) if len(sys.argv) > 2 else len(PLAN)
    os.environ["HOME"] = str(tmp)
    os.environ.pop("CRATE_CAPTURE_HOME", None)
    port = free_port()
    os.environ["CRATE_CAPTURE_PORT"] = str(port)
    from dataclasses import replace

    import uvicorn

    from crate_capture.app import create_app
    from crate_capture.config import load_config
    from crate_capture.golden.snapshot import pinned_stamp
    from crate_capture.scoring import ScoreContext, TrackInfo, load_thresholds, score
    from crate_capture.scoring.keys import parse_key
    from crate_capture.store import captures as cap

    class Idle:
        name = "idle"

        def start(self, ctx): ...
        def stop(self): ...
        def kick(self): ...
        def checks(self):
            return {"models": (True, "bench"), "worker": (True, "bench")}

    cfg = replace(load_config(), disk_min_bytes=0)
    app = create_app(cfg, pipeline=Idle())
    ctx = app.state.ctx
    th = load_thresholds()
    stamp = pinned_stamp()
    clips = []
    for i, (shown, true_bpm, key, true_key, audit, title) in enumerate(PLAN[:n]):
        cid = uuid_with(audit)
        es = None if shown >= 96 or shown < 70 else None
        res = score(
            signals(shown, key, es),
            ScoreContext(clip_len_s=12.0, capture_id=cid, track=TrackInfo(artist="Bench", title=title), analyzer_version=stamp),
            th,
        )
        cdir = cfg.library_dir / "2026" / "12" / cid
        cdir.mkdir(parents=True, exist_ok=True)
        k = parse_key(true_key)
        audio = click_wav(true_bpm, 261.6256 * 2 ** (k.tonic / 12))
        (cdir / "clip.wav").write_bytes(audio)
        (cdir / "buffer.wav").write_bytes(audio)
        meta = {"capture_id": cid, "region": {"in_frame": 0, "out_frame": 12 * SR},
                "samplette": {"title": title, "artist": "Bench", "tempo": true_bpm, "key": true_key}}
        cols = cap.result_columns(res)
        with ctx.store.tx() as conn:
            conn.execute(
                "INSERT INTO captures(capture_id, state, sha256, dir, meta, level, needs_review, audit, result,"
                " result_ref, clip_len_s, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (cid, "inserted", "0" * 64, str(cdir), json.dumps(meta), cols["level"], int(cols["needs_review"]),
                 int(cols["audit"]), json.dumps(res), "analysis-1.json", 12.0, 1_800_000_000.0 + i, 1_800_000_000.0 + i),
            )
        clips.append({"capture_id": cid, "shown_bpm": res["bpm"]["value"], "true_bpm": true_bpm, "shown_key": res["key"]["value"],
                      "true_key": true_key, "level": res["level"], "audit": cols["audit"], "title": title})
    print(json.dumps({"port": port, "db": str(cfg.db_path), "clips": clips}), flush=True)
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
    return 0


if __name__ == "__main__":
    sys.exit(main())
