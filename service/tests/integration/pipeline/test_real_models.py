"""F12 with the REAL models in the child (T42 local, T91, T95, T96). ``slow``: never in PR CI (S-KEY
weights are non-commercial; ``CRATE_CI=1`` refuses them). Needs ``crate-capture fetch-models``.
"""

from __future__ import annotations

import importlib.util
import json
import sys
import time
import uuid
from pathlib import Path

import pytest
import soundfile as sf
from f12_helpers import app_client, capture, run_capture

from crate_capture.estimators import fetch
from crate_capture.pipeline import AnalysisPipeline

pytestmark = pytest.mark.slow
SERVICE = Path(__file__).resolve().parents[3]
CLICKS = ["click_70_Amin", "click_85_Dmin", "click_92_Fmaj", "click_128_Cmaj", "click_140_Emin"]
CLICKS += ["click_171.43_Bbmaj", "click_174_Cmaj", "meter44_120_Dmaj", "steady_90_110_Gmaj"]


@pytest.fixture(autouse=True)
def _need_checkpoint():
    # a fixture, not a module skip: a module skip fires at collection and breaks PYTEST_MAX_SKIPS=0 in CI
    try:
        ok = fetch.model_path(fetch.load_manifest()["beat_this_final0"]).is_file()
    except Exception:  # pragma: no cover
        ok = False
    if not ok:  # pragma: no cover
        pytest.skip("final0 not fetched (crate-capture fetch-models)")


@pytest.fixture(scope="module")
def fx(tmp_path_factory):
    spec = importlib.util.spec_from_file_location("f12_make", SERVICE / "golden/synthetic/make.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    out = tmp_path_factory.mktemp("f12fx")
    mod.make(out, [*CLICKS, "buffer_180_126_Gmin"])
    return out


@pytest.fixture(scope="module")
def real(tmp_path_factory):
    home = tmp_path_factory.mktemp("f12real")
    with app_client(home, AnalysisPipeline(nice=10)) as c:
        yield c


def _wrong(r: dict, truth: dict) -> bool:
    tb, tk = truth.get("true_bpm"), truth.get("true_key")
    bpm_wrong = tb is not None and (r["bpm"]["warp_bpm"] is None or abs(r["bpm"]["warp_bpm"] / tb - 1) > 0.02)
    key_wrong = tk is not None and r["key"]["value"] != tk
    return bpm_wrong or key_wrong


@pytest.mark.parametrize("name", CLICKS)
def test_t95_t96_never_wrong_green(real, fx, name):
    truth = json.loads((fx / f"{name}.json").read_text())
    r = real.post("/v1/analyze", json={"request_id": str(uuid.uuid4()), "path": str(fx / f"{name}.wav")})
    assert r.status_code == 200, r.text
    res = r.json()
    if res["level"] == "green":
        assert not _wrong(res, truth), (name, res["bpm"], res["key"])
    if truth["true_bpm"] and 70 <= truth["true_bpm"] <= 95:
        assert "OCTAVE_AMBIGUOUS" in res["bpm"]["reasons"] or res["bpm"]["level"] == "red"
    if res["bpm"]["warp_bpm"] and abs(res["bpm"]["warp_bpm"] / truth["true_bpm"] - 1) < 0.02:
        assert abs(res["bpm"]["warp_bpm"] / truth["true_bpm"] - 1) < 0.001, res["bpm"]  # T95 precision


def test_t90_t91_t42_capture_180s_real(real, fx):
    y, sr = sf.read(fx / "buffer_180_126_Gmin.wav")
    truth = json.loads((fx / "buffer_180_126_Gmin.json").read_text())
    meta, audio = capture(y, (100.0, 160.0), sr=sr, tracks=[(0.0, "g")])
    t0 = time.monotonic()
    body = run_capture(real, meta, audio, timeout=120)
    dt = time.monotonic() - t0
    r = body["result"]
    assert body["state"] == "delivering"
    if r["level"] == "green":
        assert not _wrong(r, truth)
    pipe = real.pipe
    assert pipe._child.info["load_count"] == 1
    assert dt < 60
    assert pipe._child.maxrss < 2.5e9
    # F17: real models stamp the full pinned stamp, so crate-golden export takes this capture as current
    from crate_capture.golden import snapshot

    assert r["signals"]["estimators"] == snapshot.pinned_stamp()
    assert r["analyzer_version"]["estimators_code"] == snapshot.pinned_stamp()["estimators_code"]
