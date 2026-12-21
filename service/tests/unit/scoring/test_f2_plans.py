"""Every warp plan F5 emits is accepted by F2's executor (assurance C2).

Two layers: a Python mirror of lom.js ``validate()`` marker rules (fast, inside hypothesis), and the real
``device/src/live/lom.js`` run in F2's FakeLive under node (skipped if node is unavailable).
"""

from __future__ import annotations

import copy
import json
import math
import shutil
import subprocess
from pathlib import Path

import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st
from scoring_build import run, sig
from test_properties import signals

from crate_capture.scoring.warp import per_beat_markers, warp_for

HERE = Path(__file__).parent
TOL_S = 0.002  # F2 readback tolerance for sample_time


def check_plan_f2(warp: dict) -> None:
    """Mirror of lom.js validate() for markers, plus readback separability (markers > 2 ms apart)."""
    if warp["mode"] == "none":
        assert warp.get("markers", []) == []
        return
    mk = warp["markers"]
    assert len(mk) >= 2, "MARKERS_LT_2"
    prev = None
    for m in mk:
        bt, st_ = m["beat_time"], m["sample_time"]
        assert isinstance(bt, float | int) and math.isfinite(bt), "beat_time must be a finite number"
        assert isinstance(st_, float | int) and math.isfinite(st_), "sample_time must be a finite number"
        assert st_ >= 0, "sample_time < 0"
        if prev is not None:
            assert bt > prev[0] and st_ > prev[1], "markers must strictly increase"
            assert st_ - prev[1] > TOL_S, "markers closer than the readback tolerance"
        prev = (bt, st_)


messy_beats = st.lists(
    st.one_of(st.floats(0, 40), st.sampled_from([0.412, 1.0, 1.0, 1.0000001, 2.5, 2.5000001])),
    max_size=80,
)

SET = settings(max_examples=400, deadline=None, suppress_health_check=[HealthCheck.too_slow])


@SET
@given(s=signals(), beats=messy_beats, drift=st.sampled_from([0.01, 0.06, 0.2]), length=st.floats(0, 60))
def test_every_plan_passes_f2_rules(s, beats, drift, length):
    s = copy.deepcopy(s)
    s["beats_clip_s"] = beats
    s["drift"] = drift
    r = run(s, clip_len_s=length)  # never raises
    check_plan_f2(r["warp"])
    if r["warp"]["mode"] == "none":
        assert r["level"] == "red"


@pytest.mark.parametrize(
    "beats",
    [
        [0.412, 1.0, 1.0],  # assurance C2: duplicate -> ZeroDivisionError before the fix
        [0.412, 1.0, 1.0000001],  # near duplicate -> beat_time 2e8 before the fix
        [0.412, 0.412, 0.412],
        [1.0, 1.0],
        [],
    ],
)
def test_c2_duplicate_beats_under_drift_severe(beats):
    r = run(sig(drift=0.08, beats_clip_s=beats), clip_len_s=3.0)
    assert "DRIFT_SEVERE" in r["bpm"]["reasons"]
    check_plan_f2(r["warp"])
    usable = sorted(set(b for b in beats if b > 0.412 + 0.125))
    if not usable:
        assert r["warp"] == {"mode": "none"} and "WARP_UNAVAILABLE" in r["bpm"]["reasons"]


def test_c2_spacing_enforced():
    mk = per_beat_markers(
        a=120.0, m=1.0, anchor_s=0.5, beats=[0.5, 0.6, 1.0, 1.01, 1.5, 1.95], clip_len_s=2.0
    )
    assert [m["sample_time"] for m in mk] == [
        0.5,
        1.0,
        1.5,
        2.0,
    ]  # 0.6, 1.01 too close; 1.95 too near the end


def test_c2_too_few_beats_is_no_warp():
    assert warp_for(a=120.0, m=1.0, anchor_s=0.5, clip_len_s=3.0, drift_severe=True, beats=[0.5]) == {
        "mode": "none"
    }
    assert warp_for(a=120.0, m=1.0, anchor_s=0.5, clip_len_s=3.0, drift_severe=True, beats=None) == {
        "mode": "none"
    }


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_plans_run_in_f2_executor(tmp_path):
    """Real lom.js (F2) in FakeLive: validate, execute and read back a spread of F5 plans."""
    import random

    rng = random.Random(5)
    cases = []
    variants = [
        {},
        {"t_meta": 240.0},
        {"downbeat__spacing_mode": 1},
        {"t_bt": 85.7, "t_es": 85.7},
        {"t_bt": 100.0, "t_es": 140.0, "t_meta": 140.0},
        {"drift": 0.08},
        {"drift": 0.08, "beats_clip_s": [0.412, 1.0, 1.0, 1.0000001, 1.5, 2.0]},
    ]
    for v in variants:
        for _ in range(15):
            length = rng.choice([0.6, 1.5, 3.0, 9.7, 22.5, 61.0])
            r = run(sig(**v), clip_len_s=length)
            if r["warp"]["mode"] == "markers":
                cases.append(
                    {
                        "markers": r["warp"]["markers"],
                        "L": length,
                        "level": r["level"],
                        "name": r["display"]["clip_name"],
                    }
                )
    assert len(cases) > 50
    f = tmp_path / "cases.json"
    f.write_text(json.dumps(cases))
    out = subprocess.run(
        ["node", str(HERE / "f2_exec.mjs"), str(f)], capture_output=True, text=True, timeout=120
    )
    assert out.returncode == 0, out.stderr
    res = json.loads(out.stdout.strip().splitlines()[-1])
    assert res["bad"] == 0, res["first_failure"]
    assert res["ok"] == len(cases)
