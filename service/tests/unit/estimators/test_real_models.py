"""Real Beat This / Essentia / S-KEY on the synthetic fixtures. ``slow``: never in PR CI (S-KEY weights
are non-commercial; wave 1 clarification). Needs ``final0`` fetched into the models dir
(``python -m crate_capture.estimators.fetch``).
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from crate_capture.estimators import fetch

pytestmark = pytest.mark.slow


def _have_checkpoint() -> bool:
    try:
        spec = fetch.load_manifest()["beat_this_final0"]
        return fetch.model_path(spec).is_file()
    except Exception:
        return False


@pytest.fixture(scope="module", autouse=True)
def _need_checkpoint():
    # A fixture, not a module-level skip: under `-m "not slow"` (PR CI) the tests are deselected instead of
    # counted as skipped, so the CI skip ceiling (PYTEST_MAX_SKIPS=0) holds.
    if not _have_checkpoint():  # pragma: no cover
        pytest.skip("final0 not fetched (run python -m crate_capture.estimators.fetch)")


@pytest.fixture(scope="module")
def fx(tmp_path_factory, make_mod):
    out = tmp_path_factory.mktemp("f4fx")
    make_mod.make(out, [n for n in make_mod.FIXTURES if n != "buffer_180_126_Gmin"])
    return out


@pytest.fixture(scope="module")
def run(fx):
    from crate_capture.audio.io import load_audio
    from crate_capture.contracts import validate
    from crate_capture.estimators.signals import extract_signals, load_models

    models = load_models()
    cache: dict[str, tuple[dict, dict]] = {}

    def go(name: str):
        if name not in cache:
            a = load_audio(fx / f"{name}.wav")
            s = extract_signals(a.samples, a.sr, models=models)
            validate("signals", s)
            cache[name] = (s, json.loads((fx / f"{name}.json").read_text()))
        return cache[name]

    return go


@pytest.mark.parametrize(
    "name",
    ["click_70_Amin", "click_85_Dmin", "click_92_Fmaj", "click_128_Cmaj", "click_140_Emin",
     "meter44_120_Dmaj", "steady_90_110_Gmaj"],
)  # fmt: skip
def test_b05_b06_tempo_within_half_percent(run, name):
    s, t = run(name)
    assert abs(s["t_bt"] / t["true_bpm"] - 1) < 0.005
    assert abs(s["t_es"] / t["true_bpm"] - 1) < 0.01
    assert s["c_es"] >= 1.5 and s["phase_jumps"] == 0 and s["drift"] < 0.02


@pytest.mark.parametrize("name", ["click_171.43_Bbmaj", "click_174_Cmaj", "halftime_170_Amin"])
def test_b08_octave_fixtures_give_an_octave_relation(run, name):
    """Records what the models give: each estimator is the truth or an octave of it (F5 handles octave)."""
    s, t = run(name)
    for v in (s["t_bt"], s["t_es"]):
        assert min(abs(v / (t["true_bpm"] * f) - 1) for f in (0.5, 1.0, 2.0)) < 0.005


def test_j09_phase_jump_detected(run):
    s, _ = run("phasejump_120_Cmaj")
    assert s["phase_jumps"] >= 1
    assert abs(s["t_bt"] / 120 - 1) < 0.005


def test_tempo_splice_caught_by_drift(run):
    """120 -> 135 BPM is an 11% IBI change, under the 0.35 split rule: drift must catch it instead."""
    s, _ = run("splice_120_135")
    assert s["drift"] is not None and s["drift"] > 0.02


def test_d02_d03_meter(run):
    assert run("meter34_120_Dmaj")[0]["downbeat"]["spacing_mode"] == 3
    assert run("meter44_120_Dmaj")[0]["downbeat"]["spacing_mode"] == 4
    st = run("static_120_Amin")[0]["downbeat"]
    assert not (st["spacing_mode"] in (3, 4) and st["spacing_share"] >= 0.8)  # T7: never a green downbeat


def test_k10_triad_keys(run):
    names = ["triads_100_Cmaj", "triads_100_Amin", "triads_100_F#maj", "triads_100_Ebmin"]
    ok = sum(run(n)[0]["sk_top"][0][0] == run(n)[1]["true_key"] for n in names)
    assert ok >= 3


def test_n01_silence(run):
    s, _ = run("silence_60")
    assert s["t_bt"] is None and s["t_es"] is None and s["sk_top"] == [] and s["es_key"] is None


def test_n02_pink_noise_has_a_green_blocking_signal(run):
    s, _ = run("pink_noise_60")
    assert s["t_bt"] is None or (s["c_es"] is not None and s["c_es"] < 1.5) or (s["drift"] or 0) > 0.02


def test_k07_short_clip_single_window(run):
    s, _ = run("short_5_120_Cmaj")
    assert s["sk_windows"] == 1 and s["sk_vote"] is None


def test_g04_deterministic(fx):
    from crate_capture.audio.io import load_audio
    from crate_capture.estimators.signals import extract_signals

    a = load_audio(fx / "click_128_Cmaj.wav")
    assert extract_signals(a.samples, a.sr) == extract_signals(a.samples, a.sr)


_CHILD = r"""
import socket, sys
def no_net(*a, **k): raise OSError("network blocked by test")
socket.socket.connect = no_net
socket.socket.connect_ex = no_net
socket.create_connection = no_net
socket.getaddrinfo = no_net
from crate_capture.audio.io import load_audio
from crate_capture.estimators.signals import extract_signals
a = load_audio(sys.argv[1])
s = extract_signals(a.samples, a.sr)
assert s["t_bt"] is not None and s["sk_top"], s
"""


def test_m06_network_blocked_and_stdout_clean(fx):
    """Fresh process, sockets disabled: models load from disk and nothing is printed to stdout."""
    out = subprocess.run(
        [sys.executable, "-c", _CHILD, str(fx / "click_92_Fmaj.wav")],
        capture_output=True, text=True, timeout=300,
    )  # fmt: skip
    assert out.returncode == 0, out.stderr[-2000:]
    assert out.stdout == ""


@pytest.mark.mac
@pytest.mark.skipif(sys.platform != "darwin", reason="RSS units and budget are for the Mac")
def test_t13_rss_under_2gb_on_180s(tmp_path, make_mod):
    make_mod.make(tmp_path, ["buffer_180_126_Gmin"])
    bench = Path(__file__).with_name("bench_f4.py")
    out = subprocess.run(
        [sys.executable, str(bench), "rss", str(tmp_path / "buffer_180_126_Gmin.wav")],
        capture_output=True, text=True, timeout=600,
    )  # fmt: skip
    assert out.returncode == 0, out.stderr[-2000:]
    r = json.loads(out.stdout.strip().splitlines()[-1])
    assert r["peak_rss_mb"] < 2048 and r["sk_windows"] == 17


_DUMP = r"""
import json, sys
from crate_capture.audio.io import load_audio
from crate_capture.estimators.signals import extract_signals
a = load_audio(sys.argv[1])
sys.stderr.write(json.dumps(extract_signals(a.samples, a.sr), sort_keys=True))
"""


def test_g04_deterministic_across_processes(fx):
    """G1 snapshots need byte-identical signals from separate child processes (review m3)."""
    outs = [
        subprocess.run(
            [sys.executable, "-c", _DUMP, str(fx / "click_128_Cmaj.wav")],
            capture_output=True,
            text=True,
            timeout=300,
        )  # fmt: skip
        for _ in range(2)
    ]
    assert all(o.returncode == 0 for o in outs)
    a, b = (o.stderr.strip().splitlines()[-1] for o in outs)
    assert a == b and json.loads(a)["t_bt"] is not None
