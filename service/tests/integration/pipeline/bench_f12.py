"""F12 bench (not collected by pytest): GiantSteps Key previews through the REAL capture pipeline.

    cd service
    uv run --frozen python tests/integration/pipeline/bench_f12.py ~/Dev/crate-capture-data/giantsteps_key 40

Each mp3 preview (~2 min, EDM) becomes a 48 kHz s24 stereo "ring buffer"; the region is 30-90 s (60 s); the
timeline has one track entry; no Samplette metadata (labels never leak into the result). The capture goes
through ``POST /v1/captures`` -> child (F7 + F4, real models) -> parent F5 scoring -> insert event.
Labels: keys_gs+ (key, gold for this set) and Beatport ``bpm`` from meta/*.json (silver). Read-only data.
Prints one JSON line per capture, then a summary line.
"""

from __future__ import annotations

import io
import json
import resource
import statistics
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


def _label_key(root: Path, stem: str):
    from crate_capture.scoring.keys import parse_key

    f = root / "keys_gs+" / f"{stem}.txt"
    raw = f.read_text().strip() if f.is_file() else ""
    if raw and "|" not in raw and len(raw.split()) >= 2 and raw.split()[1] in ("major", "minor"):
        k = parse_key(" ".join(raw.split()[:2]))
        return k.name if k else None
    return None


def _label_bpm(root: Path, stem: str):
    f = root / "meta" / f"{stem}.json"
    try:
        b = json.loads(f.read_text()).get("bpm")
        return float(b) if b else None
    except (OSError, ValueError):
        return None


def _buffer(mp3: Path) -> tuple[bytes, int]:
    from crate_capture.audio.io import resample

    y, sr = sf.read(str(mp3), dtype="float32", always_2d=True)
    chans = [resample(y[:, i], sr, 48000) for i in range(min(2, y.shape[1]))]
    if len(chans) == 1:
        chans *= 2
    st = np.stack(chans, axis=1)
    buf = io.BytesIO()
    sf.write(buf, st, 48000, subtype="PCM_24", format="WAV")
    return buf.getvalue(), len(st)


def main(root: Path, n: int) -> None:
    from f12_helpers import app_client, post, wait_final
    from unit.api.helpers import meta_for, uuid7

    from crate_capture.pipeline import AnalysisPipeline

    home = Path(tempfile.mkdtemp(prefix="f12bench"))
    rows = []
    with app_client(home, AnalysisPipeline(nice=10)) as c:
        t_boot = time.monotonic()
        while not (c.app.state.ctx.pipeline._child and c.app.state.ctx.pipeline._child.alive):
            time.sleep(0.1)
        boot_s = time.monotonic() - t_boot
        for mp3 in sorted((root / "audio").glob("*.mp3"))[:n]:
            stem = mp3.name.removesuffix(".mp3")
            audio, frames = _buffer(mp3)
            if frames < 60 * 48000:
                print(json.dumps({"track": stem[:40], "skipped": f"{frames / 48000:.1f} s"}), flush=True)
                continue
            end = min(90 * 48000, frames - 48000)  # 60 s region, or less on a short preview
            meta = meta_for(audio, frames=frames, rate=48000, channels=2, region=(end - 60 * 48000, end))
            meta["capture_id"] = uuid7()
            meta["timeline"] = [
                {"frame": 0, "kind": "track", "youtube_id": stem.split()[0], "title": "t", "artist": "a"}
            ]
            meta["capture_health"]["peak"] = 0.5
            t0 = time.monotonic()
            r = post(c, meta, audio)
            assert r.status_code == 202, r.text
            body = wait_final(c, meta["capture_id"], timeout=300)
            dt = time.monotonic() - t0
            res = body["result"]
            lk, lb = _label_key(root, stem), _label_bpm(root, stem)
            wb = res["bpm"]["warp_bpm"]
            bpm_ok = None if (lb is None or wb is None) else abs(wb / lb - 1) <= 0.02
            key_ok = None if lk is None else res["key"]["value"] == lk
            child = c.app.state.ctx.pipeline._child
            row = {
                "track": stem[:40],
                "s": round(dt, 2),
                "level": res["level"],
                "bpm_level": res["bpm"]["level"],
                "key_level": res["key"]["level"],
                "warp_bpm": wb,
                "label_bpm": lb,
                "bpm_ok": bpm_ok,
                "key": res["key"]["value"],
                "label_key": lk,
                "key_ok": key_ok,
                "reasons": sorted(
                    {x for d in ("bpm", "key", "downbeat", "system") for x in res[d]["reasons"]}
                ),
                "child_maxrss_mb": round((child.maxrss if child else 0) / 1e6),
            }
            rows.append(row)
            print(json.dumps(row), flush=True)
        stats = dict(c.app.state.ctx.pipeline.stats)
    lat = sorted(r["s"] for r in rows)
    greens = [r for r in rows if r["level"] == "green"]
    bpm_green = [r for r in rows if r["bpm_level"] == "green" and r["bpm_ok"] is not None]
    key_green = [r for r in rows if r["key_level"] == "green" and r["key_ok"] is not None]
    parent_rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    summary = {
        "n": len(rows),
        "boot_s": round(boot_s, 1),
        "latency_p50": statistics.median(lat),
        "latency_p95": lat[min(len(lat) - 1, int(round(0.95 * (len(lat) - 1))))],
        "latency_max": lat[-1],
        "levels": {lv: sum(r["level"] == lv for r in rows) for lv in ("green", "yellow", "red")},
        "bpm_levels": {lv: sum(r["bpm_level"] == lv for r in rows) for lv in ("green", "yellow", "red")},
        "key_levels": {lv: sum(r["key_level"] == lv for r in rows) for lv in ("green", "yellow", "red")},
        "clip_green_wrong": sum(1 for r in greens if r["bpm_ok"] is False or r["key_ok"] is False),
        "clip_green": len(greens),
        "bpm_green_wrong": sum(1 for r in bpm_green if not r["bpm_ok"]),
        "bpm_green": len(bpm_green),
        "key_green_wrong": sum(1 for r in key_green if not r["key_ok"]),
        "key_green": len(key_green),
        "bpm_acc_all": round(
            sum(1 for r in rows if r["bpm_ok"]) / max(1, sum(r["bpm_ok"] is not None for r in rows)), 3
        ),
        "key_acc_all": round(
            sum(1 for r in rows if r["key_ok"]) / max(1, sum(r["key_ok"] is not None for r in rows)), 3
        ),
        "child_peak_rss_mb": max(r["child_maxrss_mb"] for r in rows),
        "parent_peak_rss_mb": round(parent_rss / (1e6 if sys.platform == "darwin" else 1e3)),
        "pipeline_stats": stats,
        "reason_counts": {
            k: sum(k in r["reasons"] for r in rows) for k in sorted({x for r in rows for x in r["reasons"]})
        },
    }
    print("SUMMARY " + json.dumps(summary), flush=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]).expanduser(), int(sys.argv[2]) if len(sys.argv) > 2 else 20)
