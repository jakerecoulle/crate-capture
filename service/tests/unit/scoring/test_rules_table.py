"""One table row per reason code and per rule boundary (F5-Y*, R*, Z*, ZR*, D*, S*).

Each row starts from the perfect-green baseline and changes only what it names, then asserts BOTH the level
and the exact reason set of one dimension (F5-G02). ``test_registry.py`` checks that the union of the reasons
below equals the registry (F5-G01).
"""

from __future__ import annotations

import pytest
from scoring_build import run, sig

# (id, signal changes, context kwargs, dimension, level, exact reasons)
TABLE: list[tuple[str, dict, dict, str, str, set[str]]] = [
    # ---- BPM: green and yellow conditions ----
    ("Y00 baseline", {}, {}, "bpm", "green", set()),
    ("Y01 AUDIO_SHORT 29.9 (T10)", {"active_s": 29.9}, {}, "bpm", "yellow", {"AUDIO_SHORT"}),
    ("Y01 AUDIO_SHORT 29.99", {"active_s": 29.99}, {}, "bpm", "yellow", {"AUDIO_SHORT"}),
    ("Y01 boundary 30.0 green", {"active_s": 30.0}, {}, "bpm", "green", set()),
    ("Y02 FEW_BEATS 15", {"n_beats": 15}, {}, "bpm", "yellow", {"FEW_BEATS"}),
    ("Y02 boundary 16 green", {"n_beats": 16}, {}, "bpm", "green", set()),
    ("Y03 EST_OCTAVE BT 120 ES 240", {"t_es": 240.0}, {}, "bpm", "yellow", {"EST_OCTAVE"}),
    ("Y03 EST_OCTAVE ratio 1.99", {"t_bt": 120.0, "t_es": 120.0 * 1.99}, {}, "bpm", "yellow", {"EST_OCTAVE"}),
    (
        "Y04 EST_DISAGREE BT 120 ES 80 meta 120 (meta sides with BT: yellow, value A)",
        {"t_bt": 120.0, "t_es": 80.0, "t_meta": 120.0},
        {},
        "bpm",
        "yellow",
        {"EST_DISAGREE"},
    ),
    (
        "Y04b EST_DISAGREE meta 3% from BT",
        {"t_bt": 100.0, "t_es": 140.0, "t_meta": 103.0},
        {},
        "bpm",
        "yellow",
        {"EST_DISAGREE", "META_DISAGREE"},
    ),
    ("Y05 MODEL_FALLBACK BT null", {"t_bt": None}, {}, "bpm", "yellow", {"MODEL_FALLBACK"}),
    ("Y05 MODEL_FALLBACK ES null", {"t_es": None}, {}, "bpm", "yellow", {"MODEL_FALLBACK"}),
    ("Y06 LOW_BEAT_CONF 1.49", {"c_es": 1.49}, {}, "bpm", "yellow", {"LOW_BEAT_CONF"}),
    ("Y06 LOW_BEAT_CONF null", {"c_es": None}, {}, "bpm", "yellow", {"LOW_BEAT_CONF"}),
    ("Y06 boundary 1.5 green", {"c_es": 1.5}, {}, "bpm", "green", set()),
    ("Y07 TEMPO_DRIFT 0.0201", {"drift": 0.0201}, {}, "bpm", "yellow", {"TEMPO_DRIFT"}),
    ("Y07 TEMPO_DRIFT null", {"drift": None}, {}, "bpm", "yellow", {"TEMPO_DRIFT"}),
    ("Y07 boundary 0.02 green", {"drift": 0.02}, {}, "bpm", "green", set()),
    ("Y08 PHASE_JUMPS 2", {"phase_jumps": 2}, {}, "bpm", "yellow", {"PHASE_JUMPS"}),
    ("Y08 boundary 1 green", {"phase_jumps": 1}, {}, "bpm", "green", set()),
    ("Y09 META_OCTAVE meta 240", {"t_meta": 240.0}, {}, "bpm", "yellow", {"META_OCTAVE"}),
    ("Y09 META_OCTAVE meta 60", {"t_meta": 60.0}, {}, "bpm", "yellow", {"META_OCTAVE"}),
    ("Y09 boundary meta 121 same", {"t_meta": 121.0}, {}, "bpm", "green", set()),
    ("Y10 META_DISAGREE meta 110", {"t_meta": 110.0}, {}, "bpm", "yellow", {"META_DISAGREE"}),
    (
        "Y11 multiple failures",
        {"active_s": 25.0, "drift": 0.03, "c_es": 1.0},
        {},
        "bpm",
        "yellow",
        {"AUDIO_SHORT", "TEMPO_DRIFT", "LOW_BEAT_CONF"},
    ),
    ("Y13 rate 1.0 green", {"health__playback_rate": 1.0}, {}, "bpm", "green", set()),
    ("Y13 rate 1+1e-7 green", {"health__playback_rate": 1.0000001}, {}, "bpm", "green", set()),
    # ---- BPM: red rules ----
    ("R01 TOO_SHORT 9.99", {"active_s": 9.99}, {}, "bpm", "red", {"TOO_SHORT", "AUDIO_SHORT"}),
    ("R01 boundary 10.0 yellow", {"active_s": 10.0}, {}, "bpm", "yellow", {"AUDIO_SHORT"}),
    (
        "R03 ESTIMATOR_CONFLICT T5 nocturne",
        {"t_bt": 34.3, "t_es": 101.7, "c_es": 1.10},
        {},
        "bpm",
        "red",
        {"ESTIMATOR_CONFLICT", "LOW_BEAT_CONF"},
    ),
    (
        "R03 T5 with meta == BT: yellow EST_DISAGREE",
        {"t_bt": 34.3, "t_es": 101.7, "c_es": 1.10, "t_meta": 34.3},
        {},
        "bpm",
        "yellow",
        {"EST_DISAGREE", "LOW_BEAT_CONF"},
    ),
    (
        "R03 T5 with meta == ES: M4 conflict (not octave)",
        {"t_bt": 34.3, "t_es": 101.7, "c_es": 1.10, "t_meta": 101.7},
        {},
        "bpm",
        "red",
        {"ESTIMATOR_CONFLICT", "META_DISAGREE", "LOW_BEAT_CONF"},
    ),
    ("R04 ESTIMATOR_CONFLICT third", {"t_bt": 120.0, "t_es": 80.0}, {}, "bpm", "red", {"ESTIMATOR_CONFLICT"}),
    (
        "R04 third, meta == ES: ESTIMATOR_CONFLICT",
        {"t_bt": 120.0, "t_es": 80.0, "t_meta": 80.0},
        {},
        "bpm",
        "red",
        {"ESTIMATOR_CONFLICT", "META_DISAGREE", "OCTAVE_AMBIGUOUS"},
    ),
    (
        "R04 third, meta agrees with neither",
        {"t_bt": 120.0, "t_es": 80.0, "t_meta": 100.0},
        {},
        "bpm",
        "red",
        {"ESTIMATOR_CONFLICT", "META_DISAGREE"},
    ),
    ("R05 DRIFT_SEVERE", {"drift": 0.0501}, {}, "bpm", "red", {"DRIFT_SEVERE", "TEMPO_DRIFT"}),
    ("R05 boundary 0.05 yellow", {"drift": 0.05}, {}, "bpm", "yellow", {"TEMPO_DRIFT"}),
    ("R06 PLAYBACK_RATE 1.25", {"health__playback_rate": 1.25}, {}, "bpm", "red", {"PLAYBACK_RATE"}),
    ("R06 PLAYBACK_RATE 0.5", {"health__playback_rate": 0.5}, {}, "bpm", "red", {"PLAYBACK_RATE"}),
    (
        "R07 red and yellow together",
        {"active_s": 9.0, "phase_jumps": 3},
        {},
        "bpm",
        "red",
        {"TOO_SHORT", "AUDIO_SHORT", "PHASE_JUMPS"},
    ),
    (
        "T18 M4 stacked tolerance: BT 100 ES 203 meta 207",
        {"t_bt": 100.0, "t_es": 203.0, "t_meta": 207.0},
        {},
        "bpm",
        "yellow",
        {"EST_OCTAVE", "META_RESOLVED"},
    ),
    (
        "OA 171.43 D&B read as 85.7 by both",
        {"t_bt": 85.715, "t_es": 85.7},
        {},
        "bpm",
        "yellow",
        {"OCTAVE_AMBIGUOUS"},
    ),
    ("OA edge 69.9 green", {"t_bt": 69.9, "t_es": 69.9}, {}, "bpm", "green", set()),
    ("OA edge 70 yellow", {"t_bt": 70.0, "t_es": 70.0}, {}, "bpm", "yellow", {"OCTAVE_AMBIGUOUS"}),
    ("OA edge 95 yellow", {"t_bt": 95.0, "t_es": 95.0}, {}, "bpm", "yellow", {"OCTAVE_AMBIGUOUS"}),
    ("OA edge 95.1 green", {"t_bt": 95.1, "t_es": 95.1}, {}, "bpm", "green", set()),
    ("OA 120 agreeing stays green", {"t_bt": 120.0, "t_es": 120.0}, {}, "bpm", "green", set()),
    (
        "OA meta agreeing does not lift the cap",
        {"t_bt": 85.715, "t_es": 85.7, "t_meta": 85.7},
        {},
        "bpm",
        "yellow",
        {"OCTAVE_AMBIGUOUS"},
    ),
    (
        "B1 WARP_UNAVAILABLE one-shot shorter than the anchor",
        {},
        {"clip_len_s": 0.3},
        "bpm",
        "red",
        {"WARP_UNAVAILABLE"},
    ),
    (
        "B1 WARP_UNAVAILABLE anchor at the clip end",
        {"downbeat__anchor_s": 4.0},
        {"clip_len_s": 4.0},
        "bpm",
        "red",
        {"WARP_UNAVAILABLE"},
    ),
    ("B1 WARP_UNAVAILABLE length 0", {}, {"clip_len_s": 0.0}, "bpm", "red", {"WARP_UNAVAILABLE"}),
    (
        "B1 NO_BEATS also has no warp",
        {"t_bt": None, "t_es": None},
        {},
        "bpm",
        "red",
        {"NO_BEATS", "WARP_UNAVAILABLE"},
    ),
    # ---- key ----
    ("Z00 baseline", {}, {}, "key", "green", set()),
    ("Z01 AUDIO_SHORT", {"active_s": 29.9}, {}, "key", "yellow", {"AUDIO_SHORT"}),
    ("Z01 boundary 30 green", {"active_s": 30.0}, {}, "key", "green", set()),
    (
        "Z02 EST_RELATIVE T2 F maj / D min margin 0.12",
        {"sk1": "F major", "sk2": "D minor", "es": "D minor", "sk_margin": 0.12},
        {},
        "key",
        "yellow",
        {"EST_RELATIVE"},
    ),
    (
        "Z02 T6 relative at margin 0.10",
        {"sk1": "D minor", "es": "F major", "sk_margin": 0.10},
        {},
        "key",
        "yellow",
        {"EST_RELATIVE"},
    ),
    (
        "Z02 relative at margin 0.50",
        {"sk1": "D minor", "es": "F major", "sk_margin": 0.50},
        {},
        "key",
        "yellow",
        {"EST_RELATIVE"},
    ),
    ("Z03 EST_PARALLEL", {"sk1": "D minor", "es": "D major"}, {}, "key", "yellow", {"EST_PARALLEL"}),
    ("Z04 EST_FIFTH", {"sk1": "C major", "es": "G major"}, {}, "key", "yellow", {"EST_FIFTH"}),
    (
        "Z05 KEY_META_RESOLVED meta == es",
        {"sk1": "C major", "es": "F# major", "k_meta": "F# major"},
        {},
        "key",
        "yellow",
        {"KEY_META_RESOLVED"},
    ),
    (
        "Z05 KEY_META_RESOLVED meta == sk1",
        {"sk1": "C major", "es": "F# major", "k_meta": "C major"},
        {},
        "key",
        "yellow",
        {"KEY_META_RESOLVED"},
    ),
    ("Z06 MODEL_FALLBACK sk null", {"sk1": None}, {}, "key", "yellow", {"MODEL_FALLBACK"}),
    ("Z06 MODEL_FALLBACK es null", {"es": None}, {}, "key", "yellow", {"MODEL_FALLBACK"}),
    ("Z07 LOW_MARGIN 0.0799", {"sk_margin": 0.0799}, {}, "key", "yellow", {"LOW_MARGIN"}),
    ("Z07 LOW_MARGIN null", {"sk_margin": None}, {}, "key", "yellow", {"LOW_MARGIN"}),
    ("Z07 boundary 0.08 green", {"sk_margin": 0.08}, {}, "key", "green", set()),
    ("Z08 LOW_VOTE 0.599", {"sk_vote": 0.599}, {}, "key", "yellow", {"LOW_VOTE"}),
    ("Z08 boundary 0.6 green", {"sk_vote": 0.6}, {}, "key", "green", set()),
    ("Z08b KEY_SINGLE_WINDOW vote null", {"sk_vote": None}, {}, "key", "yellow", {"KEY_SINGLE_WINDOW"}),
    (
        "Z08b KEY_SINGLE_WINDOW n_windows 1",
        {"sk_vote": 1.0, "n_windows": 1},
        {},
        "key",
        "yellow",
        {"KEY_SINGLE_WINDOW"},
    ),
    ("Z09 META_RELATIVE", {"k_meta": "F major"}, {}, "key", "yellow", {"META_RELATIVE"}),
    ("Z10 META_DISAGREE", {"k_meta": "A minor"}, {}, "key", "yellow", {"META_DISAGREE"}),
    ("Z10 boundary meta same green", {"k_meta": "D minor"}, {}, "key", "green", set()),
    ("ZR1 TOO_SHORT", {"active_s": 9.99}, {}, "key", "red", {"TOO_SHORT", "AUDIO_SHORT"}),
    ("ZR2 KEY_FAILED", {"sk1": None, "es": None}, {}, "key", "red", {"KEY_FAILED"}),
    ("ZR3 EST_DISAGREE", {"sk1": "C major", "es": "F# major"}, {}, "key", "red", {"EST_DISAGREE"}),
    (
        "ZR3 EST_DISAGREE meta equals neither",
        {"sk1": "C major", "es": "F# major", "k_meta": "E minor"},
        {},
        "key",
        "red",
        {"EST_DISAGREE", "META_DISAGREE"},
    ),
    ("ZR4 VERY_LOW_MARGIN", {"sk_margin": 0.0299}, {}, "key", "red", {"VERY_LOW_MARGIN", "LOW_MARGIN"}),
    ("ZR4 boundary 0.03 yellow", {"sk_margin": 0.03}, {}, "key", "yellow", {"LOW_MARGIN"}),
    (
        "V21 VERY_LOW_MARGIN stays red with resolving meta",
        {"sk1": "C major", "es": "G major", "k_meta": "G major", "sk_margin": 0.01},
        {},
        "key",
        "red",
        {"VERY_LOW_MARGIN", "LOW_MARGIN", "EST_FIFTH", "KEY_META_RESOLVED"},
    ),
    ("ZR5 PLAYBACK_RATE", {"health__playback_rate": 1.25}, {}, "key", "red", {"PLAYBACK_RATE"}),
    (
        "T19 KEY_META_RESOLVED: sk C maj, es G maj, meta G maj",
        {"sk1": "C major", "es": "G major", "k_meta": "G major"},
        {},
        "key",
        "yellow",
        {"EST_FIFTH", "KEY_META_RESOLVED"},
    ),
    # ---- downbeat ----
    (
        "D01 n3 mode4 share0.8 green",
        {"downbeat__n": 3, "downbeat__spacing_share": 0.8},
        {},
        "downbeat",
        "green",
        set(),
    ),
    ("D02 n2", {"downbeat__n": 2}, {}, "downbeat", "yellow", {"DOWNBEAT_UNRELIABLE"}),
    ("D03 mode 1 (T7)", {"downbeat__spacing_mode": 1}, {}, "downbeat", "yellow", {"DOWNBEAT_UNRELIABLE"}),
    ("D03 mode 2", {"downbeat__spacing_mode": 2}, {}, "downbeat", "yellow", {"DOWNBEAT_UNRELIABLE"}),
    ("D03 mode 5", {"downbeat__spacing_mode": 5}, {}, "downbeat", "yellow", {"DOWNBEAT_UNRELIABLE"}),
    ("D03 mode null", {"downbeat__spacing_mode": None}, {}, "downbeat", "yellow", {"DOWNBEAT_UNRELIABLE"}),
    ("D04 share 0.79", {"downbeat__spacing_share": 0.79}, {}, "downbeat", "yellow", {"DOWNBEAT_UNRELIABLE"}),
    ("D05 mode 3 green", {"downbeat__spacing_mode": 3}, {}, "downbeat", "green", set()),
    # ---- system ----
    (
        "S01 REGION_SPANS_TRACKS (T9)",
        {"health__region_spans_tracks": True},
        {},
        "system",
        "red",
        {"REGION_SPANS_TRACKS"},
    ),
    ("S01 SILENT_INPUT", {"active_s": 0.5}, {}, "system", "red", {"SILENT_INPUT"}),
    *[
        (f"S01 caller {code}", {}, {"system_reasons": (code,)}, "system", "red", {code})
        for code in (
            "ANALYSIS_FAILED",
            "INSERT_FAILED",
            "WARP_FAILED",
            "SILENT_CAPTURE",
            "CAPTURE_NO_INPUT",
            "ANALYZER_UNAVAILABLE",
            "UNSAVED_CLIP",
            "AUDIT_WRONG_GREEN",
        )
    ],
    ("S02 CAPTURE_DROPOUTS", {"health__dropped_quanta": 1}, {}, "system", "yellow", {"CAPTURE_DROPOUTS"}),
    (
        "S02 TIMELINE_MISSING",
        {"health__timeline_present": False},
        {},
        "system",
        "yellow",
        {"TIMELINE_MISSING"},
    ),
    ("S02 WARP_FALLBACK", {}, {"system_reasons": ("WARP_FALLBACK",)}, "system", "yellow", {"WARP_FALLBACK"}),
    ("M1 INVALID_SIGNALS NaN active_s", {"active_s": float("nan")}, {}, "system", "red", {"INVALID_SIGNALS"}),
    *[
        (f"S05 segment {code}", {}, {"system_reasons": (code,)}, "system", lvl, {code})
        for code, lvl in (
            ("META_INCOMPLETE", "yellow"),
            ("TRACK_BOUNDARY_NEAR", "yellow"),
            ("REGION_HAS_GAP", "yellow"),
            ("REGION_CLAMPED", "yellow"),
            ("CLIP_TOO_SHORT", "red"),
            ("BUFFER_UNREADABLE", "red"),
            ("UNSUPPORTED_AUDIO", "red"),  # F12 (wave 3 A6)
        )
    ],
    ("S03 ALERT_FAILED info", {}, {"system_reasons": ("ALERT_FAILED",)}, "system", "green", {"ALERT_FAILED"}),
    ("F16 SYNC_FAILED info", {}, {"system_reasons": ("SYNC_FAILED",)}, "system", "green", {"SYNC_FAILED"}),
    (
        "F16 SYNC_DIR_INVALID info",
        {},
        {"system_reasons": ("SYNC_DIR_INVALID",)},
        "system",
        "green",
        {"SYNC_DIR_INVALID"},
    ),
    (
        "F16 SYNC_SOURCE_MISSING info",
        {},
        {"system_reasons": ("SYNC_SOURCE_MISSING",)},
        "system",
        "green",
        {"SYNC_SOURCE_MISSING"},
    ),
]


@pytest.mark.parametrize(
    ("changes", "ctx_kw", "dim", "level", "reasons"), [r[1:] for r in TABLE], ids=[r[0] for r in TABLE]
)
def test_table(changes, ctx_kw, dim, level, reasons):
    r = run(sig(**changes), **ctx_kw)
    assert r[dim]["level"] == level
    assert set(r[dim]["reasons"]) == reasons
    assert len(r[dim]["reasons"]) == len(set(r[dim]["reasons"]))
    # clip level is the worst dimension
    rank = {"green": 0, "yellow": 1, "red": 2}
    assert r["level"] == max((r[d]["level"] for d in ("bpm", "key", "downbeat", "system")), key=rank.get)
    if level != "green":
        assert r["level"] != "green"


def test_red_reasons_listed_first():
    r = run(sig(active_s=9.0, phase_jumps=3))
    assert r["bpm"]["reasons"][0] == "TOO_SHORT"


@pytest.mark.parametrize(
    "field,bad",
    [
        ("active_s", 29.0),
        ("n_beats", 10),
        ("t_es", 174.0),
        ("c_es", 1.0),
        ("drift", 0.03),
        ("phase_jumps", 2),
        ("t_meta", 150.0),
    ],
)
def test_y12_bpm_green_needs_every_condition(field, bad):
    """F5-Y12: flipping any one of B-G1..B-G7 makes BPM non-green."""
    assert run(sig(**{field: bad}))["bpm"]["level"] != "green"


@pytest.mark.parametrize(
    "changes",
    [
        {"active_s": 29.0},
        {"es": "F major"},
        {"sk_margin": 0.05},
        {"sk_vote": 0.5},
        {"k_meta": "A minor"},
        {"health__playback_rate": 1.1},
    ],
)
def test_z11_key_green_needs_every_condition(changes):
    """F5-Z11: flipping any one of K-G1..K-G6 makes key non-green."""
    assert run(sig(**changes))["key"]["level"] != "green"


def test_d06_downbeat_caps_clip_at_yellow():
    r = run(sig(downbeat__spacing_mode=1))
    assert r["bpm"]["level"] == r["key"]["level"] == "green"
    assert r["level"] == "yellow"


def test_s04_silent_and_too_short_both_fire():
    r = run(sig(active_s=0.5))
    assert "TOO_SHORT" in r["bpm"]["reasons"] and "SILENT_INPUT" in r["system"]["reasons"]
    assert r["level"] == "red"
    assert r["display"]["clip_name"].endswith(" !")


def test_unknown_caller_reason_rejected():
    with pytest.raises(ValueError):
        run(sig(), system_reasons=("NOT_A_CODE",))
    with pytest.raises(ValueError):
        run(sig(), system_reasons=("SILENT_INPUT",))  # derived by the scorer, not passed in


SEGMENT_CODES = {
    "META_INCOMPLETE": "yellow",
    "TRACK_BOUNDARY_NEAR": "yellow",
    "REGION_HAS_GAP": "yellow",
    "REGION_CLAMPED": "yellow",
    "CLIP_TOO_SHORT": "red",
    "BUFFER_UNREADABLE": "red",
}


@pytest.mark.parametrize("code,cap", SEGMENT_CODES.items())
@pytest.mark.parametrize(
    "changes",
    [{}, {"drift": 0.03}, {"active_s": 5.0}, {"sk_margin": 0.01}],
    ids=["green", "yellow", "red", "key-red"],
)
def test_s05_segment_codes_cap_and_never_raise(code, cap, changes):
    """F7 segment-context codes: the clip becomes worst(previous, code level); never better than before."""
    rank = {"green": 0, "yellow": 1, "red": 2}
    before = run(sig(**changes))
    after = run(sig(**changes), system_reasons=(code,))
    expected = max(before["level"], cap, key=rank.get)
    assert after["level"] == expected
    assert rank[after["level"]] >= rank[before["level"]]
    assert code in after["system"]["reasons"] and "?" in after["display"]["clip_name"]
    for dim in ("bpm", "key", "downbeat"):
        assert after[dim] == before[dim]
