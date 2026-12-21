"""Reason registry, docs, purity, thresholds strictness and bad input (F5-G*, T*, X*)."""

from __future__ import annotations

import ast
import dataclasses
import re
import time
from pathlib import Path

import pytest
from scoring_build import TH, ctx, run, sig
from test_rules_table import TABLE

import crate_capture.scoring as scoring_pkg
from crate_capture.scoring import REASONS, SignalsError, ThresholdsError, parse_thresholds, score
from crate_capture.scoring.thresholds import default_path

SCORING = Path(scoring_pkg.__file__).parent
REPO = SCORING.parents[3]
DOCS = REPO / "docs" / "confidence.md"
CODE_RE = re.compile(r"^[A-Z][A-Z0-9_]+$")
NOT_REASONS = {
    "NO_WARP",
    "SEP",
    "DASH",
    "NO_BPM",
    "NO_KEY",
    "TONICS",
    "EPS",
    "MIN_SPAN_S",
    "COLORS",
    "REASONS",
}  # __all__ names


def _docs_codes() -> set[str]:
    text = DOCS.read_text()
    section = text.split("## Reason registry", 1)[1]
    return set(re.findall(r"^\| `([A-Z][A-Z0-9_]+)` \|", section, flags=re.M))


def _emitted_literals() -> set[str]:
    """Every UPPER_SNAKE string literal in the scoring modules (what the code base can emit)."""
    found: set[str] = set()
    for path in SCORING.glob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and CODE_RE.match(node.value):
                found.add(node.value)
    return found - NOT_REASONS


def test_g03_docs_registry_equals_code_registry():
    assert _docs_codes() == set(REASONS)


def test_every_emitted_code_is_in_docs():
    assert _emitted_literals() <= _docs_codes()


def test_g01_every_code_has_a_table_row():
    tested = set().union(*(row[5] for row in TABLE))
    assert set(REASONS) == tested


def test_g04_old_name_never_emitted():
    assert "EST_DISAGREE_META_RESOLVED" not in _emitted_literals()


BANNED_IMPORTS = {"os", "time", "random", "socket", "subprocess", "pathlib", "datetime", "uuid"}


@pytest.mark.parametrize("module", ["agree", "fuse", "rules", "naming", "warp", "audit", "keys", "score"])
def test_t05_purity(module):
    tree = ast.parse((SCORING / f"{module}.py").read_text())
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            assert not {a.name.split(".")[0] for a in node.names} & BANNED_IMPORTS
        if isinstance(node, ast.ImportFrom) and node.module:
            assert node.module.split(".")[0] not in BANNED_IMPORTS
        if isinstance(node, ast.Attribute):
            assert node.attr not in {"now", "today", "uuid4", "urandom"}


# ---------------- thresholds ----------------
TEXT = default_path().read_text()


def test_t03_version_stamped():
    from crate_capture.scoring import load_thresholds

    assert run(sig())["analyzer_version"]["thresholds"] == TH.version == "test-rules-pinned"
    prod = load_thresholds()
    assert run(sig(), th=prod)["analyzer_version"]["thresholds"] == prod.version


# ---------------- production values (these follow tuning; rule tests use the pinned fixture) ----------------
def test_production_key_thresholds_interim_f11():
    """F11 calibration (docs/calibration-report.md, key): interim until ~100 user labels exist."""
    from crate_capture.scoring import load_thresholds

    prod = load_thresholds()
    assert prod.key.margin_min == 0.5
    assert prod.key.vote_min == 0.6
    assert prod.key.margin_red == 0.03
    assert prod.calibrated is False


def test_production_rule_semantics_unchanged():
    """Green still needs every check: with production values a perfect clip is green, and each key check
    still flips it (margin just under the tuned 0.5, vote under 0.6, relative key)."""
    from crate_capture.scoring import load_thresholds

    prod = load_thresholds()
    assert run(sig(sk_margin=0.5), th=prod)["level"] == "green"
    assert run(sig(sk_margin=0.4999), th=prod)["key"]["reasons"] == ["LOW_MARGIN"]
    assert run(sig(sk_margin=0.6, sk_vote=0.599), th=prod)["key"]["reasons"] == ["LOW_VOTE"]
    assert run(sig(sk_margin=0.9, es="F major"), th=prod)["key"]["level"] == "yellow"


def test_pinned_fixture_differs_from_production_only_in_tuned_knobs():
    """The rule-test fixture may only diverge on the tunable knobs (c_es_min, drift_max, margin_min) and the
    version, so rule tests still exercise production structure."""
    import dataclasses

    from crate_capture.scoring import load_thresholds

    prod = load_thresholds()
    tuned = {"c_es_min", "drift_max", "margin_min"}
    for section in ("bpm", "key", "downbeat", "system", "naming", "audit"):
        a, b = dataclasses.asdict(getattr(prod, section)), dataclasses.asdict(getattr(TH, section))
        assert {k for k in a if a[k] != b[k]} <= tuned, section


@pytest.mark.parametrize("key", ["c_es_min", "drift_max", "rel_tol", "active_green_s"])
def test_t04_missing_key_is_loud(key):
    text = re.sub(rf"^{key} = .*$", "", TEXT, flags=re.M)
    with pytest.raises(ThresholdsError, match=key):
        parse_thresholds(text)


@pytest.mark.parametrize(
    "old,new",
    [
        ("modulus = 5", 'modulus = "5"'),
        ("calibrated = false", "calibrated = 0"),
        ("drift_max = 0.02", "drift_max = nan"),
    ],
)
def test_t04_mistyped_key_is_loud(old, new):
    with pytest.raises(ThresholdsError):
        parse_thresholds(TEXT.replace(old, new))


def test_t04_unknown_key_is_loud():
    with pytest.raises(ThresholdsError, match="unknown"):
        parse_thresholds(TEXT.replace("[audit]", "[audit]\ntypo_key = 1"))


@pytest.mark.parametrize(
    "section,knob,value,changes,dim",
    [
        ("bpm", "c_es_min", 3.6, {}, "bpm"),
        ("bpm", "drift_max", 0.001, {}, "bpm"),
        ("bpm", "active_green_s", 80.0, {}, "bpm"),
        ("bpm", "n_beats_green", 200, {}, "bpm"),
        ("bpm", "phase_jumps_max", -1, {}, "bpm"),
        ("bpm", "rel_tol", 0.0001, {}, "bpm"),
        ("key", "margin_min", 0.2, {}, "key"),
        ("key", "vote_min", 0.9, {}, "key"),
        ("downbeat", "n_min", 30, {}, "downbeat"),
        ("downbeat", "spacing_share_min", 0.95, {}, "downbeat"),
        ("system", "silent_active_s", 100.0, {}, "system"),
        ("bpm", "playback_rate_tol", 0.5, {"health__playback_rate": 1.25}, "bpm"),
    ],
)
def test_t01_each_knob_moves_its_boundary(section, knob, value, changes, dim):
    before = run(sig(**changes))
    sub = dataclasses.replace(getattr(TH, section), **{knob: value})
    after = run(sig(**changes), th=dataclasses.replace(TH, **{section: sub}))
    assert before[dim]["level"] != after[dim]["level"]


def test_t02_alternate_thresholds_file(tmp_path):
    from crate_capture.scoring import load_thresholds

    p = tmp_path / "mutant_thresholds.toml"
    p.write_text(re.sub(r'^version = ".*"$', 'version = "mutant"', TEXT, count=1, flags=re.M))
    th = load_thresholds(p)
    assert run(sig(), th=th)["analyzer_version"]["thresholds"] == "mutant"


def test_t06_calibrated_flag_does_not_change_levels():
    cal = dataclasses.replace(TH, calibrated=True)
    for changes in ({}, {"drift": 0.03}, {"active_s": 5}):
        assert run(sig(**changes))["level"] == run(sig(**changes), th=cal)["level"]


# ---------------- bad input ----------------
@pytest.mark.parametrize(
    "mutate",
    [
        lambda s: s.pop("active_s"),
        lambda s: s.update(t_bt="85"),
        lambda s: s.update(active_s=-1.0),
        lambda s: s.update(sk_margin=1.5),
        lambda s: s.update(t_meta=0),
        lambda s: s.update(k_meta="D# Major"),
        lambda s: s.update(schema="signals/2"),
        lambda s: s["health"].update(playback_rate="1.0"),
        lambda s: s.update(sk_top=[["D minor", 0.4], ["F major", 0.2], ["A minor", 0.1]]),
    ],
    ids=[
        "x01-missing",
        "x02-string",
        "x03-negative",
        "x03-margin>1",
        "x05-meta-zero",
        "x05-raw-key-name",
        "x09-v2",
        "x06-rate-string",
        "x04-three-top",
    ],
)
def test_x_invalid_signals_raise(mutate):
    s = sig()
    mutate(s)
    with pytest.raises(SignalsError):
        score(s, ctx(), TH)


def test_x04_one_top_entry_no_margin_not_green():
    r = run(sig(sk_top=[["D minor", 0.4]], sk_margin=None))
    assert r["key"]["level"] == "yellow" and "LOW_MARGIN" in r["key"]["reasons"]


def test_x08_unknown_fields_ignored():
    assert run(sig(extra_field={"a": 1}))["level"] == "green"


def test_x07_huge_beat_list_drift_severe_fast():
    s = sig(drift=0.09, beats_clip_s=[0.4 + i * 0.5 for i in range(10_000)])
    t0 = time.perf_counter()
    r = run(s, clip_len_s=5001.0)
    assert time.perf_counter() - t0 < 1.0
    assert len(r["warp"]["markers"]) > 9_000


def test_c5_f4_sk_windows_field():
    r = run(sig(sk_vote=1.0, sk_windows=1))
    assert r["key"]["level"] == "yellow" and "KEY_SINGLE_WINDOW" in r["key"]["reasons"]
    assert run(sig(sk_windows=6))["key"]["level"] == "green"


@pytest.mark.parametrize("drop", ["health", "downbeat", "t_bt", "active_s"])
def test_c6_broken_dict_without_validation_is_typed_error(drop):
    s = sig()
    del s[drop]
    with pytest.raises(SignalsError):
        score(s, ctx(), TH, validate=False)


def test_c3_model_fallback_meaning_covers_missing_secondary():
    assert "One of the two estimators" in REASONS["MODEL_FALLBACK"].meaning
