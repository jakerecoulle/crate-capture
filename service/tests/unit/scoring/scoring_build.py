"""Shared builders for the F5 scoring tests. Every result produced through :func:`run` is schema-validated."""

from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

from crate_capture import contracts
from crate_capture.scoring import ScoreContext, TrackInfo, load_thresholds, score

PINNED = Path(__file__).with_name("rules_thresholds.toml")
TH = load_thresholds(PINNED)  # rule tests never depend on tuned production values
CAPTURE_ID_AUDIT = "0193f2a4-6b1c-7d3e-9f00-4a5b6c7d0000"  # tail 0x0000 % 5 == 0
CAPTURE_ID_NO_AUDIT = "0193f2a4-6b1c-7d3e-9f00-4a5b6c7d0001"


def baseline() -> dict[str, Any]:
    """Test-plan baseline: perfect green in every dimension (F5-Y00)."""
    return {
        "schema": "signals/1",
        "active_s": 79.0,
        "n_beats": 118,
        "t_bt": 120.01,
        "t_es": 119.9,
        "c_es": 3.5,
        "drift": 0.006,
        "ibi_cv": 0.012,
        "phase_jumps": 0,
        "downbeat": {
            "n": 29,
            "spacing_mode": 4,
            "spacing_share": 0.93,
            "anchor_s": 0.412,
            "beats_per_bar": 4,
        },
        "sk_top": [["D minor", 0.41], ["F major", 0.22]],
        "sk_margin": 0.19,
        "sk_vote": 0.83,
        "es_key": ["D minor", 0.74],
        "t_meta": None,
        "k_meta": None,
        "health": {
            "dropped_quanta": 0,
            "playback_rate": None,
            "timeline_present": True,
            "region_spans_tracks": False,
        },
        "beats_clip_s": [0.412 + i * 60 / 120.01 for i in range(118)],
        "lsfit": {"period_s": 60 / 120.01, "intercept_s": 0.412},
    }


def sig(**changes: Any) -> dict[str, Any]:
    """Baseline with changes; nested keys use ``__``: ``downbeat__n=2``, ``health__playback_rate=1.25``.

    Special keys: ``sk1``/``sk2`` (key names, set ``sk_top``), ``es`` (key name or None).
    """
    s = baseline()
    for k, v in changes.items():
        if k == "sk1":
            s["sk_top"] = [] if v is None else [[v, 0.41]] + s["sk_top"][1:]
            if v is None:
                s["sk_margin"] = s["sk_vote"] = None
        elif k == "sk2":
            s["sk_top"] = s["sk_top"][:1] + ([] if v is None else [[v, 0.22]])
        elif k == "es":
            s["es_key"] = None if v is None else [v, 0.7]
        elif "__" in k:
            outer, inner = k.split("__", 1)
            s[outer][inner] = v
        else:
            s[k] = v
    return s


def ctx(**kw: Any) -> ScoreContext:
    kw.setdefault("clip_len_s", 22.5)
    kw.setdefault("capture_id", CAPTURE_ID_NO_AUDIT)
    kw.setdefault("track", TrackInfo(artist="Artist", title="Title"))
    return ScoreContext(**kw)


def run(signals: dict[str, Any], th=TH, **ctx_kw: Any) -> dict[str, Any]:
    """Score and validate against ``result.v1.json`` (every result in the suite goes through here)."""
    before = copy.deepcopy(signals)
    result = score(signals, ctx(**ctx_kw), th)
    contracts.validate("result", result)
    assert signals == before, "score() mutated its input"
    return result
