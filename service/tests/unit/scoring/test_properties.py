"""Hypothesis properties (F5-V11..V24). Every generated result is validated against result.v1.json (V15)."""

from __future__ import annotations

import copy
import re

from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st
from scoring_build import TH, run

from crate_capture.scoring.keys import TONICS
from crate_capture.scoring.naming import fmt_bpm

RANK = {"green": 0, "yellow": 1, "red": 2}
KEYS = [f"{t} {m}" for t in TONICS for m in ("major", "minor")]
SETTINGS = settings(max_examples=400, deadline=None, suppress_health_check=[HealthCheck.too_slow])

opt = st.one_of
bpm = st.floats(30, 240)
key = st.sampled_from(KEYS)


@st.composite
def signals(draw):
    t_bt = draw(opt(st.none(), bpm))
    # bias ES towards interesting relations with BT
    rel = draw(st.sampled_from([1.0, 1.0, 1.005, 2.0, 0.5, 1.5, 1 / 1.5, None]))
    if t_bt is not None and rel is not None and draw(st.booleans()):
        t_es = t_bt * rel
    else:
        t_es = draw(opt(st.none(), bpm))
    meta_rel = draw(st.sampled_from([None, 1.0, 1.01, 1.03, 2.0, 0.5, 1.4]))
    base = t_es if (t_es is not None and draw(st.booleans())) else t_bt
    if meta_rel is None or base is None:
        t_meta = draw(opt(st.none(), bpm))
    else:
        t_meta = base * meta_rel
    sk1 = draw(opt(st.none(), key))
    es = draw(opt(st.none(), st.just(sk1) if sk1 else key, key))
    sk2 = draw(opt(st.none(), key)) if sk1 else None
    k_meta = draw(opt(st.none(), st.just(sk1) if sk1 else key, st.just(es) if es else key, key))
    a = t_bt or t_es
    n_beats = draw(st.integers(0, 400))
    beats = [] if a is None else [0.2 + i * 60 / a for i in range(min(n_beats, 120))]
    s = {
        "schema": "signals/1",
        "active_s": draw(st.floats(0, 200)),
        "n_beats": n_beats,
        "t_bt": t_bt,
        "t_es": t_es,
        "c_es": draw(opt(st.none(), st.floats(0, 5.32))),
        "drift": draw(opt(st.none(), st.floats(0, 0.1))),
        "ibi_cv": None,
        "phase_jumps": draw(st.integers(0, 4)),
        "downbeat": {
            "n": draw(st.integers(0, 40)),
            "spacing_mode": draw(opt(st.none(), st.integers(0, 6))),
            "spacing_share": draw(opt(st.none(), st.floats(0, 1))),
            "anchor_s": draw(opt(st.none(), st.floats(0, 3))),
            "beats_per_bar": 4,
        },
        "sk_top": ([[sk1, 0.4]] + ([[sk2, 0.2]] if sk2 else [])) if sk1 else [],
        "sk_margin": draw(opt(st.none(), st.floats(0, 1))) if sk1 else None,
        "sk_vote": draw(opt(st.none(), st.floats(0, 1))) if sk1 else None,
        "es_key": [es, 0.7] if es else None,
        "t_meta": t_meta,
        "k_meta": k_meta,
        "health": {
            "dropped_quanta": draw(st.integers(0, 2)),
            "playback_rate": draw(st.sampled_from([None, 1.0, 1.0000001, 0.5, 1.25])),
            "timeline_present": draw(st.booleans()),
            "region_spans_tracks": draw(st.booleans()),
        },
        "beats_clip_s": beats,
        "lsfit": None,
    }
    if draw(st.booleans()):
        s["n_windows"] = draw(st.integers(1, 20))
    return s


clip_len = st.floats(1.0, 180.0)


# ---------------- independent oracle (written from spec §4.4, not from rules.py) ----------------
def _same(a, b, tol=0.02):
    return a is not None and b is not None and abs(a / b - 1) <= tol + 1e-9


def oracle_green(s) -> dict[str, bool]:
    h = s["health"]
    rate_ok = h["playback_rate"] is None or abs(h["playback_rate"] - 1) <= 1e-6
    active = s["active_s"]
    bt, es, meta = s["t_bt"], s["t_es"], s["t_meta"]
    bpm_green = (
        active >= 30
        and s["n_beats"] >= 16
        and _same(bt, es)
        and s["c_es"] is not None
        and s["c_es"] >= 1.5
        and s["drift"] is not None
        and s["drift"] <= 0.02
        and s["phase_jumps"] <= 1
        and (meta is None or _same(bt, meta))
        and rate_ok
    )
    sk1 = s["sk_top"][0][0] if s["sk_top"] else None
    esk = s["es_key"][0] if s["es_key"] else None
    key_green = (
        active >= 30
        and sk1 is not None
        and sk1 == esk
        and s["sk_margin"] is not None
        and s["sk_margin"] >= 0.08
        and s["sk_vote"] is not None
        and s["sk_vote"] >= 0.6
        and s.get("n_windows", 2) > 1
        and (s["k_meta"] is None or s["k_meta"] == sk1)
        and rate_ok
    )
    d = s["downbeat"]
    db_green = (
        d["n"] >= 3
        and d["spacing_mode"] in (3, 4)
        and d["spacing_share"] is not None
        and d["spacing_share"] >= 0.8
    )
    sys_green = (
        h["dropped_quanta"] == 0 and h["timeline_present"] and not h["region_spans_tracks"] and active >= 1
    )
    return {"bpm": bpm_green, "key": key_green, "downbeat": db_green, "system": sys_green}


@SETTINGS
@given(s=signals(), length=clip_len)
def test_v24_green_iff_oracle(s, length):
    """Silent-error guard: green exactly when every spec condition holds (independent re-implementation)."""
    r = run(s, clip_len_s=length)
    o = oracle_green(s)
    for dim in ("bpm", "key", "downbeat", "system"):
        assert (r[dim]["level"] == "green") == o[dim], dim
    assert (r["level"] == "green") == all(o.values())


@SETTINGS
@given(s=signals(), length=clip_len)
def test_v11_metadata_never_makes_green(s, length):
    """T11 as clarified (M4 overrides): metadata may change red <-> yellow, but never produces a green."""
    with_meta = run(s, clip_len_s=length)
    bare = copy.deepcopy(s)
    bare["t_meta"] = bare["k_meta"] = None
    without = run(bare, clip_len_s=length)
    for dim in ("bpm", "key", "downbeat", "system"):
        if with_meta[dim]["level"] == "green":
            assert without[dim]["level"] == "green", dim
    if with_meta["level"] == "green":
        assert without["level"] == "green"


@SETTINGS
@given(s=signals(), length=clip_len)
def test_v12_name_tempo_is_warp_tempo_and_non_green_has_question_mark(s, length):
    r = run(s, clip_len_s=length)
    name = r["display"]["clip_name"]
    w = r["bpm"]["warp_bpm"]
    if w is None:
        assert name.startswith("?? BPM")
    else:
        assert re.match(r"^(\d+(?:\.\d)?) BPM", name).group(1) == fmt_bpm(w, TH.naming.round_tol)
        mk = r["warp"].get("markers") or []
        if len(mk) >= 2 and "DRIFT_SEVERE" not in r["bpm"]["reasons"]:
            a, b = mk[0], mk[-1]
            tempo = (b["beat_time"] - a["beat_time"]) / (b["sample_time"] - a["sample_time"]) * 60
            assert abs(tempo / w - 1) < 1e-3
    if r["level"] != "green":
        assert "?" in name
    if r["system"]["level"] == "red":
        assert name.endswith(" !")
    if r["warp"]["mode"] == "markers":
        assert abs(r["warp"]["markers"][-1]["sample_time"] - length) < 1e-6  # Live tail rule


@SETTINGS
@given(s=signals(), length=clip_len)
def test_v14_deterministic(s, length):
    assert run(s, clip_len_s=length) == run(copy.deepcopy(s), clip_len_s=length)


@SETTINGS
@given(s=signals(), length=clip_len)
def test_v16_reasons_consistent_with_levels(s, length):
    r = run(s, clip_len_s=length)
    for dim in ("bpm", "key", "downbeat", "system"):
        lv, reasons = r[dim]["level"], r[dim]["reasons"]
        if lv == "green":
            assert set(reasons) <= {"ALERT_FAILED"}
        else:
            assert reasons


@SETTINGS
@given(s=signals(), length=clip_len)
def test_v17_octave_and_relative_never_green(s, length):
    from crate_capture.scoring.agree import bpm_rel, key_rel
    from crate_capture.scoring.keys import parse_key

    r = run(s, clip_len_s=length)
    if s["t_bt"] and s["t_es"] and bpm_rel(s["t_bt"], s["t_es"], 0.02) == "octave":
        assert r["bpm"]["level"] != "green"
    if s["t_meta"] and (s["t_bt"] or s["t_es"]):
        if bpm_rel(s["t_bt"] or s["t_es"], s["t_meta"], 0.02) == "octave":
            assert r["bpm"]["level"] != "green"
    if s["sk_top"] and s["es_key"]:
        if key_rel(parse_key(s["sk_top"][0][0]), parse_key(s["es_key"][0])) == "relative":
            assert r["key"]["level"] != "green"


@SETTINGS
@given(
    s=signals(),
    length=clip_len,
    which=st.sampled_from(["active_s", "c_es", "sk_margin", "sk_vote", "drift", "phase_jumps"]),
    amount=st.floats(0.01, 1.0),
)
def test_v22_worsening_never_improves(s, length, which, amount):
    before = run(s, clip_len_s=length)
    worse = copy.deepcopy(s)
    v = worse[which]
    if v is None:
        return
    if which in ("drift",):
        worse[which] = v + amount * 0.1
    elif which == "phase_jumps":
        worse[which] = v + 1
    else:
        worse[which] = v * (1 - amount)
    after = run(worse, clip_len_s=length)
    for dim in ("bpm", "key", "downbeat", "system"):
        assert RANK[after[dim]["level"]] >= RANK[before[dim]["level"]], dim
    assert RANK[after["level"]] >= RANK[before["level"]]


@SETTINGS
@given(t=st.floats(40, 220), j=st.floats(-0.004, 0.004))
def test_v23_swapping_agreeing_estimators_changes_no_level(t, j):
    from scoring_build import sig

    a = run(sig(t_bt=t, t_es=t * (1 + j)))
    b = run(sig(t_bt=t * (1 + j), t_es=t))
    assert a["level"] == b["level"] and a["bpm"]["reasons"] == b["bpm"]["reasons"]
