"""M1 bench: generated click WAVs through the full capture pipeline, fake click models and (if fetched) the
real models. Prints level, name, bars, and the grid error against the known downbeats. No sound, no Live,
never port 47823.

    cd service && uv run --frozen python tests/integration/pipeline/bench_m1.py [--real]
"""

from __future__ import annotations

import argparse
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1])]

from m1_helpers import BASE, CASES, PORT, run_case, truth  # noqa: E402
from test_m1_grid_fit import beat_to_s  # noqa: E402
from unit.api.helpers import config_for  # noqa: E402

from crate_capture.pipeline import AnalysisPipeline  # noqa: E402


def bench(pipe, label: str) -> None:
    from fastapi.testclient import TestClient

    from crate_capture.app import create_app

    home = Path(tempfile.mkdtemp(prefix="m1bench"))
    app = create_app(config_for(home, port=PORT, features_key=False), pipeline=pipe)
    print(f"\n### {label}\n")
    cols = ["case", "level", "name", "reasons", "loop", "bars"]
    cols += ["start err ms", "beat-phase err ms", "loop-end err ms", "max bar-line err ms", "s"]
    print("| " + " | ".join(cols) + " |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    with TestClient(app, base_url=BASE, raise_server_exceptions=False) as c:
        for case in CASES:
            t0 = time.monotonic()
            out = run_case(c, case)
            dt = time.monotonic() - t0
            p, tr = out["payload"], truth(case)
            w = p["warp"]
            reg = w.get("region") or {}
            mk = w.get("markers") or []
            beat_ms = 60000 / case.bpm
            if mk:
                start = abs(beat_to_s(mk, 0) - tr["anchor_s"]) * 1000
                # off by whole beats = right tempo grid, wrong bar line
                phase = min(start % beat_ms, beat_ms - start % beat_ms)
                bpb = reg.get("beats_per_bar") or case.beats_per_bar
                bars = reg.get("bars") or tr["bars"]
                bar_s = bpb * 60 / case.bpm
                lines = [
                    abs(beat_to_s(mk, n * bpb) - (tr["anchor_s"] + n * bar_s)) * 1000 for n in range(bars + 1)
                ]
                end = None
                if reg.get("looping"):
                    end = abs(beat_to_s(mk, reg["end_beat"]) - tr["end_s"]) * 1000
            else:
                start, phase, lines, end = None, None, [None], None

            def f(x):
                return "-" if x is None else f"{x:.2f}"

            worst = max(lines) if lines[0] is not None else None
            why = ",".join(p["reasons"]) or "-"
            row = [case.name, p["level"], f"`{p['clip_name']}`", why]
            row += [reg.get("looping"), reg.get("bars", "-")]
            row += [f(start), f(phase), f(end), f(worst), f"{dt:.1f}"]
            print("| " + " | ".join(str(x) for x in row) + " |")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--real", action="store_true", help="also run the real models (needs fetch-models)")
    a = ap.parse_args()
    from f12_helpers import pipeline

    bench(pipeline(models_args={"accent_rel": 0.7}), "fake click models (exact onsets)")
    if a.real:
        bench(AnalysisPipeline(nice=10), "real models (Beat This final0 + Essentia; key computed, not used)")


if __name__ == "__main__":
    main()
