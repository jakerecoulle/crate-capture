"""Hypothesis properties (F5-V11..V24). Every generated result is validated against result.v1.json (V15)."""

from __future__ import annotations

import copy
import re

import pytest
from hypothesis import HealthCheck, example, given, settings
from hypothesis import strategies as st
from scoring_build import TH, run

from crate_capture.scoring.keys import TONICS
from crate_capture.scoring.naming import fmt_bpm

RANK = {"green": 0, "yellow": 1, "red": 2}
KEYS = [f"{t} {m}" for t in TONICS for m in ("major", "minor")]
SETTINGS = settings(max_examples=400, deadline=None, suppress_health_check=[HealthCheck.too_slow])

opt = st.one_of
bpm = st.one_of(st.floats(30, 240), st.floats(68, 97))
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


clip_len = st.one_of(st.floats(1.0, 180.0), st.floats(0.0, 3.0))  # includes clips shorter than the anchor


# ---------------- independent oracle (written from spec §4.4, not from rules.py) ----------------
def _same(a, b, tol=0.02):
    return a is not None and b is not None and abs(a / b - 1) <= tol + 1e-9


def oracle_green(s, clip_len_s: float = 30.0) -> dict[str, bool]:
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
    # leader ruling B1: BPM green also needs a warp, i.e. the anchor at least 10 ms before the clip end
    if db_green and d["anchor_s"] is not None:
        anchor = d["anchor_s"]
    else:
        later = [b for b in s["beats_clip_s"] if b >= 0]
        anchor = min(later) if later else (d["anchor_s"] if d["anchor_s"] is not None else 0.0)
    bpm_green = bpm_green and clip_len_s > 0 and clip_len_s - anchor >= 0.01
    # user rule 2026-12-21: a fused tempo in [70, 95] is never green (its double is as plausible)
    fused = meta if meta is not None else bt
    bpm_green = bpm_green and not (70 <= fused <= 95)
    sys_green = (
        h["dropped_quanta"] == 0 and h["timeline_present"] and not h["region_spans_tracks"] and active >= 1
    )
    return {"bpm": bpm_green, "key": key_green, "downbeat": db_green, "system": sys_green}


@SETTINGS
@given(s=signals(), length=clip_len)
def test_v24_green_iff_oracle(s, length):
    """Silent-error guard: green exactly when every spec condition holds (independent re-implementation)."""
    r = run(s, clip_len_s=length)
    o = oracle_green(s, length)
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
    else:
        # leader ruling B1: no warp is never green, and the BPM part is flagged
        assert r["level"] == "red" and "WARP_UNAVAILABLE" in r["bpm"]["reasons"]
        assert name.startswith("?? BPM") or name.split(" · ")[0].find("?") > 0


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
@example(t=95.25, j=-0.0039)  # assurance C1: swapping moves A across the 95 band edge (95.25 vs 94.88)
@example(t=69.9, j=0.004)  # ... and across the 70 edge
@example(t=94.97, j=0.001)  # shown "95" vs 95.07 shown "95.1"
def test_v23_swapping_agreeing_estimators_changes_no_level(t, j):
    """Swapping agreeing BT and ES changes nothing, except that A (the warp tempo) is BT: when only one of
    the two orderings puts A in the octave-risk band, the only difference allowed is OCTAVE_AMBIGUOUS."""
    from scoring_build import sig

    a = run(sig(t_bt=t, t_es=t * (1 + j)))
    b = run(sig(t_bt=t * (1 + j), t_es=t))
    ra = [x for x in a["bpm"]["reasons"] if x != "OCTAVE_AMBIGUOUS"]
    rb = [x for x in b["bpm"]["reasons"] if x != "OCTAVE_AMBIGUOUS"]
    assert ra == rb
    if ("OCTAVE_AMBIGUOUS" in a["bpm"]["reasons"]) == ("OCTAVE_AMBIGUOUS" in b["bpm"]["reasons"]):
        assert a["level"] == b["level"]


# ---------------- M1: non-finite input is red INVALID_SIGNALS, with or without validation ----------------
def _numeric_paths(obj, path=()):
    if isinstance(obj, bool):
        return
    if isinstance(obj, int | float):
        yield path
    elif isinstance(obj, dict):
        for k, v in obj.items():
            yield from _numeric_paths(v, (*path, k))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from _numeric_paths(v, (*path, i))


def _inject(s, path, value):
    target = s
    for p in path[:-1]:
        target = target[p]
    target[path[-1]] = value


@SETTINGS
@given(
    s=signals(),
    data=st.data(),
    bad=st.sampled_from([float("nan"), float("inf"), float("-inf")]),
    validate=st.booleans(),
)
def test_m1_non_finite_anywhere_is_red_invalid_signals(s, data, bad, validate):
    from scoring_build import ctx

    from crate_capture import contracts
    from crate_capture.scoring import score

    # every input: any numeric leaf of the signals, the clip length or the segment (re-review)
    paths = [("signals", *p) for p in _numeric_paths(s)] + [("clip_len_s",), ("segment", "end_s")]
    path = data.draw(st.sampled_from(paths))
    s = copy.deepcopy(s)
    kw = {"segment": {"start_s": 0.0, "end_s": 60.0, "active_s": 50.0, "bounded_by": ["end"]}}
    if path[0] == "signals":
        _inject(s, path[1:], bad)
    elif path[0] == "clip_len_s":
        kw["clip_len_s"] = bad
    else:
        kw["segment"]["end_s"] = bad
    r = score(s, ctx(**kw), TH, validate=validate)
    contracts.validate("result", r)
    assert r["level"] == "red" and "INVALID_SIGNALS" in r["system"]["reasons"], path
    assert r["display"]["clip_name"].endswith(" !")


def test_m1_every_numeric_field_of_the_baseline():
    """Exhaustive: NaN, +inf and -inf in each numeric leaf of the baseline, validation on and off."""
    from scoring_build import ctx, sig

    from crate_capture import contracts
    from crate_capture.scoring import score

    base = sig(beats_clip_s=[0.412, 1.1])
    paths = list(_numeric_paths(base))
    assert len(paths) > 20
    for path in paths:
        for bad in (float("nan"), float("inf"), float("-inf")):
            for validate in (True, False):
                s = copy.deepcopy(base)
                _inject(s, path, bad)
                r = score(s, ctx(), TH, validate=validate)
                contracts.validate("result", r)
                assert r["level"] == "red" and "INVALID_SIGNALS" in r["system"]["reasons"], path


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
@pytest.mark.parametrize("where", ["clip_len_s", "segment"])
def test_m1_non_finite_context_is_red_invalid_signals(bad, where):
    """Every numeric input, not only the signals: clip length and the segment from the pipeline."""
    from scoring_build import ctx, sig

    from crate_capture import contracts
    from crate_capture.scoring import score

    kw = (
        {"clip_len_s": bad}
        if where == "clip_len_s"
        else {"segment": {"start_s": 0.0, "end_s": bad, "active_s": 79.0, "bounded_by": ["end"]}}
    )
    for validate in (True, False):
        r = score(sig(), ctx(**kw), TH, validate=validate)
        contracts.validate("result", r)
        assert r["level"] == "red" and r["system"]["reasons"] == ["INVALID_SIGNALS"]
        assert r["warp"] == {"mode": "none"}


# ---------------- OCTAVE_AMBIGUOUS: band applies to value, warp_bpm and the shown number ----------------
SWEEP = [round(69.0 + i * 0.01, 2) for i in range(2701)]  # 69.00 .. 96.00


def _shown(name: str) -> float:
    return float(re.match(r"^(\d+(?:\.\d)?) BPM", name).group(1))


@pytest.mark.parametrize("meta_ratio", [None, 1.019, 1 / 1.019], ids=["no-meta", "meta-above", "meta-below"])
def test_octave_band_sweep_shown_number_never_green(meta_ratio):
    """Sweep 69.00-96.00 by 0.01 (BT = ES = x, optional agreeing metadata). If value, warp_bpm or the
    number the name shows is in [70, 95]: never green. If all three are outside: the band does not fire."""
    from scoring_build import sig

    for x in SWEEP:
        meta = None if meta_ratio is None else x * meta_ratio
        r = run(sig(t_bt=x, t_es=x, t_meta=meta))
        shown = _shown(r["display"]["clip_name"])
        in_band = any(70 <= v <= 95 for v in (r["bpm"]["value"], r["bpm"]["warp_bpm"], shown))
        if in_band:
            assert r["bpm"]["level"] != "green" and r["level"] != "green", (x, meta, shown)
            assert "OCTAVE_AMBIGUOUS" in r["bpm"]["reasons"], (x, meta)
        else:
            assert "OCTAVE_AMBIGUOUS" not in r["bpm"]["reasons"], (x, meta)


@pytest.mark.parametrize("x", [69.96, 95.03, 95.04, 95.05])
def test_octave_band_rounding_edges(x):
    from scoring_build import sig

    r = run(sig(t_bt=x, t_es=x))
    assert _shown(r["display"]["clip_name"]) in (70.0, 95.0)
    assert r["bpm"]["level"] == "yellow" and "OCTAVE_AMBIGUOUS" in r["bpm"]["reasons"]


def test_octave_band_bt_94_meta_95_8_is_not_green():
    """Re-review blocker: value 95.8 (meta) is outside the band but the warp and name are 94."""
    from scoring_build import sig

    r = run(sig(t_bt=94.0, t_es=94.0, t_meta=95.8))
    assert r["bpm"]["value"] == 95.8 and r["bpm"]["warp_bpm"] == 94.0
    assert r["bpm"]["level"] == "yellow" and "OCTAVE_AMBIGUOUS" in r["bpm"]["reasons"]
    assert r["display"]["clip_name"].startswith("94 BPM? (188)")
