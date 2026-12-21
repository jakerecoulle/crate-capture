"""Fusion branches (F5-F*) and the required regression tests T1-T3, T5-T7, T10, T17-T19 (spec §4.7)."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from scoring_build import TH, ctx, run, sig

from crate_capture import contracts
from crate_capture.scoring import TrackInfo, failure_result
from crate_capture.scoring.fuse import fuse_bpm, fuse_key
from crate_capture.scoring.keys import parse_key

B = TH.bpm


def K(s):
    return parse_key(s)


def tempo(markers):
    a, b = markers[0], markers[-1]
    return (b["beat_time"] - a["beat_time"]) / (b["sample_time"] - a["sample_time"]) * 60


# ---------------- BPM fusion branches ----------------
@pytest.mark.parametrize(
    "bt,es,meta,value,source,m,warp",
    [
        (85.0, 85.0, None, 85.0, "analysis", 1.0, 85.0),  # F01
        (85.0, 85.0, 85.5, 85.5, "samplette", 1.0, 85.0),  # F02 meta same: value meta, warp A
        (85.0, None, 170.0, 170.0, "samplette", 2.0, 170.0),  # F03 meta octave up
        (170.0, None, 85.0, 85.0, "samplette", 0.5, 85.0),  # F04 meta octave down
        (85.0, 85.0, 128.0, 85.0, "analysis", 1.0, 85.0),  # F05 meta different: ignored
        (None, 100.0, None, 100.0, "analysis", 1.0, 100.0),  # F06 fallback to ES
        (None, None, None, None, "none", None, None),  # F07 nothing
        (None, None, 120.0, None, "none", None, None),  # F07 meta alone never makes a value
        (100.0, 100.0, 100.5, 100.5, "samplette", 1.0, 100.0),  # F08 warp is m*A, never value
        (100.0, 203.0, 207.0, 207.0, "samplette", 2.0, 200.0),  # T18 M4 stacked tolerance
        (100.0, 140.0, 140.0, 140.0, "samplette", 1.0, 100.0),  # M4 conflict: warp stays on beats
        (120.0, 80.0, 120.0, 120.0, "analysis", 1.0, 120.0),  # 3:2 split, meta sides with BT: value A
    ],
)
def test_bpm_fusion_branches(bt, es, meta, value, source, m, warp):
    f = fuse_bpm(bt, es, meta, B)
    assert f.value == (pytest.approx(value) if value is not None else None)
    assert f.source == source
    assert f.m == m
    assert f.warp_bpm == (pytest.approx(warp) if warp is not None else None)


def test_f06_model_fallback_reason():
    r = run(sig(t_bt=None, t_es=100.0))
    assert r["bpm"]["value"] == 100.0 and "MODEL_FALLBACK" in r["bpm"]["reasons"]


def test_f07_no_beats_name():
    r = run(sig(t_bt=None, t_es=None))
    assert r["bpm"]["value"] is None and r["bpm"]["source"] == "none"
    assert r["display"]["clip_name"].startswith("?? BPM")
    assert r["warp"] == {"mode": "none"} and "WARP_UNAVAILABLE" in r["bpm"]["reasons"]


def test_f09_candidates_order_unique_and_octaves():
    assert fuse_bpm(85.0, 170.0, 85.0, B).candidates == (85.0, 170.0, 42.5)  # T1
    assert fuse_bpm(120.0, 120.5, None, B).candidates == (120.0,)  # 0.4 % apart: unique at 1 %
    assert fuse_bpm(120.0, 122.0, None, B).candidates == (120.0, 122.0)  # 1.7 % apart: both kept
    # OCTAVE_AMBIGUOUS band adds the double and half even when the estimators agree
    assert fuse_bpm(85.0, 85.0, None, B).candidates == (85.0, 170.0, 42.5)


def test_f10_runner_up():
    assert fuse_bpm(85.0, 170.0, 85.0, B).runner_up == 170.0
    assert fuse_bpm(120.0, 120.0, None, B).runner_up is None
    assert fuse_bpm(85.0, 85.0, None, B).runner_up == 170.0  # octave-risk band


def test_m4_flags():
    f = fuse_bpm(100.0, 203.0, 207.0, B)
    assert f.meta_resolved and not f.conflict
    f = fuse_bpm(100.0, 140.0, 140.0, B)
    assert f.meta_resolved and f.conflict
    # estimators agree: M4 does not apply even if meta is within 4 % of ES (§4.4 META_DISAGREE instead)
    f = fuse_bpm(100.0, 101.9, 105.0, B)
    assert not f.meta_resolved and not f.conflict and f.value == 100.0


# ---------------- key fusion branches ----------------
@pytest.mark.parametrize(
    "sk1,es,meta,value,source",
    [
        ("D minor", "D minor", None, "D minor", "analysis"),  # F20
        ("D minor", "D minor", "D minor", "D minor", "samplette"),  # F21
        ("F major", "F major", "D minor", "D minor", "samplette"),  # F22 relative -> meta
        ("C major", "C major", "G major", "C major", "analysis"),  # F23 fifth -> A
        (None, "E minor", None, "E minor", "analysis"),  # F24 fallback
        (None, None, "E minor", None, "none"),  # F25 meta alone never makes a value
        ("C major", "G major", "G major", "G major", "samplette"),  # T19 M4
    ],
)
def test_key_fusion_branches(sk1, es, meta, value, source):
    f = fuse_key(K(sk1), None, K(es), K(meta))
    assert (f.value.name if f.value else None) == value
    assert f.source == source


def test_f22_meta_relative_reason():
    r = run(sig(sk1="F major", es="F major", k_meta="D minor"))
    assert r["key"]["value"] == "D minor" and r["key"]["reasons"] == ["META_RELATIVE"]
    assert r["key"]["tonic"] == 2 and r["key"]["mode"] == "minor"


def test_f26_key_candidates_and_runner_up():
    f = fuse_key(K("D minor"), K("F major"), K("D minor"), K("A minor"))
    assert [k.name for k in f.candidates] == ["D minor", "F major", "A minor"]
    assert f.runner_up.name == "F major"


# ---------------- §4.7 regression tests ----------------
def test_T1_octave_estimators_meta_agrees_with_bt():
    r = run(sig(t_bt=85.0, t_es=170.0, t_meta=85.0))
    assert r["bpm"]["level"] == "yellow"
    assert "EST_OCTAVE" in r["bpm"]["reasons"]
    assert r["bpm"]["value"] == 85.0
    assert 170.0 in r["bpm"]["candidates"]
    assert r["level"] != "green"
    assert r["display"]["clip_name"].startswith("85 BPM? (170)")


def test_T1_85_170_85_never_green_at_any_confidence():
    r = run(sig(t_bt=85.0, t_es=170.0, t_meta=85.0, c_es=5.3, drift=0.0, n_beats=500, active_s=170.0))
    assert r["bpm"]["level"] == "yellow" and r["level"] == "yellow"


def test_T2_relative_key_margin_0_12():
    r = run(sig(sk1="F major", sk2="D minor", es="D minor", sk_margin=0.12))
    assert r["key"]["level"] == "yellow"
    assert r["key"]["reasons"] == ["EST_RELATIVE"]
    assert r["display"]["clip_name"].endswith("F maj / D min?")


def test_T3_meta_octave_uses_meta_and_name_equals_warp():
    r = run(sig(t_bt=87.0, t_es=174.0, t_meta=174.0))
    b = r["bpm"]
    assert b["value"] == 174.0 and b["source"] == "samplette"
    assert set(b["reasons"]) == {"EST_OCTAVE", "META_OCTAVE"} and b["level"] == "yellow"
    assert b["warp_bpm"] == 174.0
    assert r["display"]["clip_name"].startswith("174 BPM? (87)")
    assert tempo(r["warp"]["markers"]) == pytest.approx(174.0, rel=1e-5)


def test_T3_contract_example_reproduced():
    """The F0 example result.t3-yellow-octave.json is what the scorer produces from its signals."""
    root = Path(contracts.schemas_dir()).parent / "examples" / "valid"
    example = json.loads((root / "result.t3-yellow-octave.json").read_text())
    r = run(example["signals"], track=TrackInfo(artist="Artist B", title="Song B"), clip_len_s=22.5)
    for k in ("value", "source", "warp_bpm", "level", "reasons"):
        assert r["bpm"][k] == example["bpm"][k], k
    assert r["key"]["value"] == example["key"]["value"] and r["key"]["level"] == "green"
    assert r["display"]["clip_name"] == example["display"]["clip_name"]
    assert r["display"]["color_rgb"] == example["display"]["color_rgb"]
    assert r["display"]["track_name"] == example["display"]["track_name"]
    assert r["level"] == "yellow"


def test_T5_nocturne_red():
    r = run(sig(t_bt=34.3, t_es=101.7, c_es=1.10))
    assert r["bpm"]["level"] == "red" and "ESTIMATOR_CONFLICT" in r["bpm"]["reasons"]


def test_T6_relative_margin_0_10():
    r = run(sig(sk1="D minor", es="F major", sk_margin=0.10))
    assert r["key"]["level"] == "yellow" and r["key"]["reasons"] == ["EST_RELATIVE"]


def test_T7_static_harmony_downbeat_every_beat():
    s = sig(downbeat__spacing_mode=1, downbeat__anchor_s=1.5)  # F4 anchor ignored when downbeat is doubtful
    r = run(s)
    assert r["downbeat"]["level"] == "yellow" and r["level"] in ("yellow", "red")
    first_beat = min(b for b in s["beats_clip_s"] if b >= 0)
    assert r["downbeat"]["anchor_s"] == pytest.approx(first_beat)
    assert r["warp"]["markers"][0]["sample_time"] == pytest.approx(first_beat)
    assert re.match(r"^120 BPM\? · ", r["display"]["clip_name"])


def test_T10_29_9_seconds_never_green():
    r = run(sig(active_s=29.9))
    assert r["bpm"]["level"] == r["key"]["level"] == r["level"] == "yellow"


def test_T17_failed_new_capture():
    r = failure_result("ANALYSIS_FAILED", ctx(track=TrackInfo(hhmm="22:10")), TH)
    contracts.validate("result", r)
    assert r["display"]["clip_name"] == "?? BPM · ?? key !"
    assert r["display"]["track_name"] == "Capture 22:10"
    assert r["level"] == "red" and r["warp"] == {"mode": "none"} and r["audit"] is False
    assert r["system"]["reasons"] == ["ANALYSIS_FAILED"]


def test_m5_failed_existing_clip_prefix():
    r = failure_result("ANALYZER_UNAVAILABLE", ctx(), TH, original_clip_name="My loop")
    contracts.validate("result", r)
    assert r["display"]["clip_name"] == "? My loop"
    r = failure_result("ANALYZER_UNAVAILABLE", ctx(), TH, original_clip_name="? My loop")
    assert r["display"]["clip_name"] == "? My loop"


@pytest.mark.parametrize("reason", ["SILENT_CAPTURE", "UNSAVED_CLIP", "REGION_SPANS_TRACKS"])
def test_failure_result_other_red_codes(reason):
    r = failure_result(reason, ctx(), TH)
    contracts.validate("result", r)
    assert reason in r["system"]["reasons"]


@pytest.mark.parametrize("reason", ["CAPTURE_DROPOUTS", "NO_BEATS", "BOGUS"])
def test_failure_result_needs_red_system_code(reason):
    with pytest.raises(ValueError):
        failure_result(reason, ctx(), TH)


def test_T18_bpm_meta_resolved():
    r = run(sig(t_bt=100.0, t_es=203.0, t_meta=207.0))
    b = r["bpm"]
    assert b["value"] == 207.0 and b["source"] == "samplette" and b["warp_bpm"] == 200.0
    assert "META_RESOLVED" in b["reasons"] and b["level"] == "yellow"
    assert r["display"]["clip_name"].startswith("200 BPM?")


def test_T18_bpm_non_octave_is_estimator_conflict():
    r = run(sig(t_bt=100.0, t_es=140.0, t_meta=140.0))
    assert r["bpm"]["level"] == "red" and "ESTIMATOR_CONFLICT" in r["bpm"]["reasons"]
    assert r["bpm"]["value"] == 140.0 and r["bpm"]["warp_bpm"] == 100.0
    assert r["warp"]["mode"] == "markers"  # still inserted, warped on the measured beats
    assert r["display"]["clip_name"].startswith("100 BPM? (140)")


def test_T19_key_meta_resolved():
    r = run(sig(sk1="C major", es="G major", k_meta="G major"))
    k = r["key"]
    assert k["value"] == "G major" and "KEY_META_RESOLVED" in k["reasons"] and k["level"] == "yellow"


def test_T19_other_with_meta_equal_to_one_is_yellow_not_red():
    assert run(sig(sk1="C major", es="F# major", k_meta="F# major"))["key"]["level"] == "yellow"
    assert run(sig(sk1="C major", es="F# major", k_meta="E minor"))["key"]["level"] == "red"


def test_octave_ambiguous_171_dnb_read_as_half_time():
    """F4 bench: both estimators gave 85.7 on a 171.43 BPM D&B track: yellow, double shown, warp on beats."""
    r = run(sig(t_bt=85.715, t_es=85.7))
    assert r["bpm"]["level"] == "yellow" and r["bpm"]["reasons"] == ["OCTAVE_AMBIGUOUS"]
    assert r["bpm"]["warp_bpm"] == 85.715 and 171.43 in r["bpm"]["candidates"]
    assert r["display"]["clip_name"].startswith("85.7 BPM? (171.4)")


def test_octave_ambiguous_metadata_does_not_lift_the_cap():
    r = run(sig(t_bt=85.715, t_es=85.7, t_meta=85.7))
    assert r["bpm"]["level"] == "yellow" and "OCTAVE_AMBIGUOUS" in r["bpm"]["reasons"]
    # metadata at the double resolves the value to 171.4 (out of the band): META_OCTAVE, still yellow
    r = run(sig(t_bt=85.715, t_es=85.7, t_meta=171.43))
    assert r["bpm"]["value"] == 171.43 and r["bpm"]["level"] == "yellow"
    assert "OCTAVE_AMBIGUOUS" not in r["bpm"]["reasons"] and "META_OCTAVE" in r["bpm"]["reasons"]
