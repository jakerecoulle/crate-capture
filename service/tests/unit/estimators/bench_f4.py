"""F4 bench (not collected by pytest). Real models; run locally only (S-KEY weights are non-commercial).

    cd service
    uv run --frozen python golden/synthetic/make.py /tmp/f4fx
    uv run --frozen python tests/unit/estimators/bench_f4.py accuracy /tmp/f4fx
    uv run --frozen python tests/unit/estimators/bench_f4.py rss /tmp/f4fx/buffer_180_126_Gmin.wav
    uv run --frozen python tests/unit/estimators/bench_f4.py timing /tmp/f4fx/buffer_180_126_Gmin.wav
    uv run --frozen python tests/unit/estimators/bench_f4.py giantsteps DATA/giantsteps_key 20

Each mode prints a JSON line per item to stdout (the bench's own output; models print to stderr).
"""

from __future__ import annotations

import json
import resource
import sys
import time
from pathlib import Path

import numpy as np


def _rel(a, b):
    return None if a is None or b is None else a / b - 1.0


def accuracy(fx_dir: Path) -> None:
    from crate_capture.audio.io import load_audio
    from crate_capture.contracts import validate
    from crate_capture.estimators.signals import extract_signals, load_models

    models = load_models()
    for wav in sorted(fx_dir.glob("*.wav")):
        truth = json.loads(wav.with_suffix(".json").read_text())
        a = load_audio(wav)
        t0 = time.perf_counter()
        s = extract_signals(a.samples, a.sr, models=models)
        dt = time.perf_counter() - t0
        validate("signals", s)
        tb = truth.get("true_bpm")
        print(
            json.dumps(
                {
                    "fixture": wav.stem,
                    "true_bpm": tb,
                    "t_bt": s["t_bt"],
                    "err_bt": _rel(s["t_bt"], tb),
                    "t_es": s["t_es"],
                    "err_es": _rel(s["t_es"], tb),
                    "c_es": s["c_es"],
                    "n_beats": s["n_beats"],
                    "phase_jumps": s["phase_jumps"],
                    "drift": s["drift"],
                    "downbeat": s["downbeat"],
                    "true_key": truth.get("true_key"),
                    "sk_top": s["sk_top"],
                    "sk_margin": s["sk_margin"],
                    "sk_vote": s["sk_vote"],
                    "sk_windows": s["sk_windows"],
                    "es_key": s["es_key"],
                    "active_s": s["active_s"],
                    "secs": round(dt, 3),
                }
            ),
            flush=True,
        )


def rss(wav: Path) -> None:
    """Fresh process: load models + extract the whole file; report peak RSS (T13)."""
    from crate_capture.audio.io import load_audio
    from crate_capture.estimators.signals import extract_signals, load_models

    t0 = time.perf_counter()
    models = load_models()
    t_load = time.perf_counter() - t0
    a = load_audio(wav)
    t1 = time.perf_counter()
    s = extract_signals(a.samples, a.sr, models=models)
    t_ex = time.perf_counter() - t1
    peak_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (
        1024 * 1024 if sys.platform == "darwin" else 1024
    )
    print(
        json.dumps(
            {
                "file": wav.name,
                "duration_s": a.duration_s,
                "cold_load_s": round(t_load, 2),
                "first_extract_s": round(t_ex, 2),
                "peak_rss_mb": round(peak_mb, 1),
                "sk_windows": s["sk_windows"],
                "t_bt": s["t_bt"],
            }
        ),
        flush=True,
    )


def timing(wav: Path, seconds: float = 120.0, runs: int = 3) -> None:
    """Warm extraction on a ``seconds`` segment (spec: max_s = 120), median of ``runs`` (F4-P04)."""
    from crate_capture.audio.io import load_audio
    from crate_capture.estimators.signals import extract_signals, load_models

    models = load_models()
    a = load_audio(wav)
    seg = a.samples[: int(seconds * a.sr)]
    extract_signals(seg[: a.sr * 10], a.sr, models=models)  # warm-up
    times = []
    for _ in range(runs):
        t0 = time.perf_counter()
        extract_signals(seg, a.sr, models=models)
        times.append(time.perf_counter() - t0)
    print(
        json.dumps(
            {
                "segment_s": len(seg) / a.sr,
                "runs": [round(t, 2) for t in times],
                "median_s": round(float(np.median(times)), 2),
            }
        ),
        flush=True,
    )


def giantsteps(root: Path, n: int = 20) -> None:
    """Read-only smoke on GiantSteps Key previews (EDM, ~2 min mp3). Key labels only."""
    from crate_capture.audio.io import ANY_SNDFILE, load_audio
    from crate_capture.estimators.keys import parse_key
    from crate_capture.estimators.signals import extract_signals, load_models

    models = load_models()
    audio = sorted((root / "audio").glob("*.mp3"))[:n]
    for mp3 in audio:
        label_f = root / "keys_gs+" / (mp3.name.removesuffix(".mp3") + ".txt")
        raw = label_f.read_text().strip() if label_f.is_file() else ""
        # keys_gs+ adds a mode flavour ("F minor dorian"); "X | Y" (ambiguous) and "other" are skipped
        label = None
        if raw and "|" not in raw and len(raw.split()) >= 2 and raw.split()[1] in ("major", "minor"):
            label = parse_key(" ".join(raw.split()[:2]))
        a = load_audio(mp3, formats=ANY_SNDFILE)
        t0 = time.perf_counter()
        s = extract_signals(a.samples, a.sr, models=models)
        print(
            json.dumps(
                {
                    "track": mp3.name,
                    "label": label,
                    "sk1": s["sk_top"][0][0] if s["sk_top"] else None,
                    "sk_margin": s["sk_margin"],
                    "sk_vote": s["sk_vote"],
                    "es_key": s["es_key"][0] if s["es_key"] else None,
                    "t_bt": s["t_bt"],
                    "t_es": s["t_es"],
                    "c_es": s["c_es"],
                    "secs": round(time.perf_counter() - t0, 2),
                }
            ),
            flush=True,
        )


if __name__ == "__main__":
    mode, arg = sys.argv[1], Path(sys.argv[2]).expanduser()
    if mode == "accuracy":
        accuracy(arg)
    elif mode == "rss":
        rss(arg)
    elif mode == "timing":
        timing(arg)
    elif mode == "giantsteps":
        giantsteps(arg, int(sys.argv[3]) if len(sys.argv) > 3 else 20)
    else:
        raise SystemExit(f"unknown mode {mode}")
