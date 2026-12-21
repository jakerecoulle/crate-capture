"""G1-G7 each shown passing and failing on a crafted input; SER definitions (test plan G*, D*, BP*, KY*)."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from crate_capture.golden.eval import (
    EvalError,
    bpm_off,
    cp_upper,
    key_wrong,
    level_problems,
)
from crate_capture.golden.labels import parse_key_label

from .conftest import STAMP, corpus, empty_baseline, label, run
from .crafted import signals, snap


def gate(ev, name):
    return ev.gate(name)


def test_corpus_levels(th):
    snaps, labels = corpus(2, 2, 2, 1)
    ev = run(snaps, labels, th, baseline=empty_baseline(wrong_green=["g/wrong_000", "g/wrong_001"]))
    lv = {c.clip_id.split("_")[0]: c.level for c in ev.clips}
    assert lv == {
        "g/right": "green",
        "g/wrong": "green",
        "g/yellow": "yellow",
        "g/unl": "green",
        "synthetic/ok": "green",
    }
    snaps, labels = corpus(5, 0, 2, 1)
    ev = run(snaps, labels, th)
    assert ev.ok and ev.provisional and ev.verdict == "provisional"


# ---------------------------------------------------------------------------------------------- G1


def test_g1_stale_stamp_is_exit_2_not_a_gate(th):
    snaps, labels = corpus(1)
    snaps[0] = snap(snaps[0].clip_id, signals(), {**STAMP, "skey": "other"})
    with pytest.raises(EvalError, match="STALE_SNAPSHOTS"):
        run(snaps, labels, th)


@pytest.mark.parametrize(
    "mut",
    [
        {"segmenter": None},
        {"extra": "x"},
        {"signals_schema": "signals/2"},
        {"essentia": ""},
        {"estimators_code": "x"},
    ],
)
def test_g1_partial_or_extra_stamp(th, mut):
    st = {k: v for k, v in {**STAMP, **mut}.items() if v is not None}
    snaps, labels = corpus(1)
    snaps[0] = snap(snaps[0].clip_id, signals(), st)
    with pytest.raises(EvalError, match="STALE_SNAPSHOTS"):
        run(snaps, labels, th)


def test_g1_baseline_stamp_disagrees_with_code(th):
    snaps, labels = corpus(1)
    with pytest.raises(EvalError, match="STALE_SNAPSHOTS"):
        run(snaps, labels, th, baseline=empty_baseline(stamp={**STAMP, "beat_this": "old"}))


def test_estimator_code_hash_tracks_estimators_table_not_scoring(monkeypatch, tmp_path):
    from crate_capture.golden import snapshot as sn
    from crate_capture.scoring import thresholds as tmod

    orig = tmod.default_path().read_text()
    h0 = sn.estimators_code_hash()
    toml = tmp_path / "t.toml"
    monkeypatch.setattr(tmod, "default_path", lambda: toml)
    toml.write_text(orig.replace("window_s = 20.0", "window_s = 5.0"))
    assert sn.estimators_code_hash() != h0
    toml.write_text(orig.replace("margin_min = 0.08", "margin_min = 0.5"))
    assert sn.estimators_code_hash() == h0  # scoring knobs are not part of the stamp (G1-08)


def test_estimator_code_hash_tracks_source(monkeypatch, tmp_path):
    import crate_capture.estimators as est
    from crate_capture.golden import snapshot as sn

    h0 = sn.estimators_code_hash()
    fake = tmp_path / "estimators"
    shutil.copytree(Path(est.__file__).parent, fake, ignore=shutil.ignore_patterns("__pycache__"))
    monkeypatch.setattr(est, "__file__", str(fake / "__init__.py"))
    assert sn.estimators_code_hash() == h0
    (fake / "tempo.py").write_text((fake / "tempo.py").read_text() + "\n# changed\n")
    assert sn.estimators_code_hash() != h0


def test_g1_history_rows_are_kept_and_current_row_used(th):
    snaps, labels = corpus(1)
    old = snap(snaps[0].clip_id, signals(margin=0.01), {**STAMP, "skey": "old"})
    ev = run([old, *snaps], labels, th)
    assert gate(ev, "G1").ok and ev.clips[0].level == "green"


# ---------------------------------------------------------------------------------------------- G2


def test_g2_new_wrong_green_fails_and_known_one_does_not(th):
    snaps, labels = corpus(1, 1)
    ev = run(snaps, labels, th)
    assert not gate(ev, "G2").ok and gate(ev, "G2").clips == ["g/wrong_000"]
    ev2 = run(snaps, labels, th, baseline=empty_baseline(wrong_green=["g/wrong_000"]))
    assert gate(ev2, "G2").ok
    assert ev2.ser() == (1, 2)  # the baseline never forgives in G3 counts (G2-02)


def test_g2_removed_clip_fails(th):
    snaps, labels = corpus(1)
    base = empty_baseline(clips={"g/gone": {"set": "gold"}})
    ev = run(snaps, labels, th, baseline=base)
    assert not gate(ev, "G2").ok and "removed:g/gone" in gate(ev, "G2").clips


def test_g2_relabel_makes_clip_newly_wrong(th):
    snaps, labels = corpus(1)
    labels["g/right_000"] = label("g/right_000", 200.0, "C major")
    assert not gate(run(snaps, labels, th), "G2").ok


# ---------------------------------------------------------------------------------------------- G3


@pytest.mark.parametrize(
    "right,wrong,ok",
    [
        (30, 0, True),
        (28, 2, False),  # 6.7%
        (29, 1, True),  # 3.3%
        (29, 2, False),  # 2/31 = 6.45%
        (38, 2, True),  # exactly 5.0% passes (> fails)
        (38, 3, False),  # 3/41
        (95, 5, True),
        (94, 6, False),
    ],
)
def test_g3_boundaries_when_verified(th, right, wrong, ok):
    snaps, labels = corpus(right, wrong, fill_to=100)
    base = empty_baseline(wrong_green=[f"g/wrong_{i:03d}" for i in range(wrong)])
    ev = run(snaps, labels, th, baseline=base)
    assert ev.verified and gate(ev, "G3").ok is ok


@pytest.mark.parametrize(
    "right,wrong,fill,ok",
    [
        (29, 0, 100, True),  # 29 greens: provisional
        (30, 0, 99, True),  # 99 labelled songs: provisional (B3)
        (28, 2, 40, True),  # 6.7%, but the CP lower bound (1.2%) is under 5%: provisional, warned
        (24, 5, 29, False),  # 5/29: CP lower bound 7.0% > 5% is conclusive even while provisional (S2)
        (2, 3, 5, False),
    ],
)
def test_g3_provisional(th, right, wrong, fill, ok):
    snaps, labels = corpus(right, wrong, fill_to=fill)
    base = empty_baseline(wrong_green=[f"g/wrong_{i:03d}" for i in range(wrong)])
    ev = run(snaps, labels, th, baseline=base)
    assert ev.provisional and gate(ev, "G3").ok is ok
    assert "provisional: insufficient evidence" in gate(ev, "G3").detail
    assert sum("wrong-green while provisional" in w for w in ev.warnings) == wrong


def test_still_needed_counts(th):
    snaps, labels = corpus(10, 0, fill_to=60)
    assert run(snaps, labels, th).still_needed() == (
        "40 more labelled songs, 20 more gold greens with a BPM label, 20 more gold greens with a key label"
    )


@pytest.mark.parametrize(
    "partial", [{"bpm": None}, {"key": None}, {"bpm": None, "key": None, "downbeat_ok": True}]
)
def test_partial_labels_never_fill_the_other_dimension(th, partial):
    """B2: 120 labelled songs, 40 greens, but the greens carry only one kind of label."""
    snaps, labels = corpus(40, 0, fill_to=120)
    for i in range(40):
        cid = f"g/right_{i:03d}"
        kw = {"bpm": 100.0, "key": "C major", "downbeat_ok": None, **partial}
        labels[cid] = label(cid, kw["bpm"], kw["key"], kw["downbeat_ok"])
    ev = run(snaps, labels, th)
    assert ev.provisional and not ev.verified and ev.verdict == "provisional"


def test_verified_needs_100_songs_and_30_greens_per_dimension(th):
    ev = run(*corpus(30, 0, fill_to=100), th)
    assert ev.verified and ev.verdict == "pass"


def test_g3_calibrated_without_evidence_fails(th):
    import dataclasses

    th2 = dataclasses.replace(th, calibrated=True)
    assert not gate(run(*corpus(40), th2), "G3").ok  # 40 greens, only 40 labelled songs
    assert gate(run(*corpus(30, fill_to=100), th2), "G3").ok


def test_g3_ignores_yellow_unlabelled_synthetic_and_secondary(th):
    snaps, labels = corpus(30, 0, n_unlabelled=10, fill_to=100)
    snaps.append(snap("synthetic/bad", signals(), STAMP, "synthetic", {"bpm": 50.0, "key": "C major"}))
    sec = [snap(f"ds/{i}", signals(), STAMP, "secondary", {"bpm": 50.0, "key": "C major"}) for i in range(50)]
    ev = run(snaps, labels, th, secondary=sec)
    assert ev.ser() == (0, 30) and gate(ev, "G3").ok
    assert not gate(ev, "G5").ok  # the synthetic one is caught by G5 instead


def test_secondary_rows_in_gated_file_rejected(th):
    snaps, labels = corpus(1)
    snaps.append(snap("ds/x", signals(), STAMP, "secondary", {"bpm": 100.0}))
    with pytest.raises(EvalError):
        run(snaps, labels, th)


# ---------------------------------------------------------------------------------------------- G4


@pytest.mark.parametrize("greens,ok", [(8, False), (9, True)])
def test_g4_green_fraction(th, greens, ok):
    snaps, labels = corpus(greens, 0, n_yellow=30 - greens)
    assert gate(run(snaps, labels, th), "G4").ok is ok


def test_g4_provisional_below_30_labels(th):
    snaps, labels = corpus(0, 0, n_yellow=29)
    assert gate(run(snaps, labels, th), "G4").ok


def test_g4_always_yellow_scorer_fails(th):
    snaps, labels = corpus(0, 0, n_yellow=40)
    ev = run(snaps, labels, th)
    assert ev.ser() == (0, 0) and not gate(ev, "G4").ok


# ---------------------------------------------------------------------------------------------- G5


def test_g5_synthetic_wrong_green_fails(th):
    snaps, labels = corpus(1)
    snaps.append(
        snap("synthetic/octave", signals(bpm=120.0), STAMP, "synthetic", {"bpm": 240.0, "key": "C major"})
    )
    ev = run(snaps, labels, th)
    assert not gate(ev, "G5").ok and "synthetic/octave" in gate(ev, "G5").clips
    assert ev.ser() == (0, 1)  # synthetic never in gold SER (G5-07)


def test_g5_no_synthetic_or_missing_or_unmeasured_fails(th):
    snaps, labels = corpus(1, synthetic=False)
    assert not gate(run(snaps, labels, th), "G5").ok
    snaps, labels = corpus(1)
    base = empty_baseline(clips={"synthetic/gone": {"set": "synthetic"}})
    assert "missing:synthetic/gone" in gate(run(snaps, labels, th, baseline=base), "G5").clips
    snaps.append(snap("synthetic/nosig", None, STAMP, "synthetic", {"bpm": 100.0, "key": "C major"}))
    assert "unmeasured:synthetic/nosig" in gate(run(snaps, labels, th), "G5").clips


def test_g5_wrong_but_flagged_is_fine(th):
    snaps, labels = corpus(1)
    snaps.append(
        snap("synthetic/oct", signals(bpm=85.0), STAMP, "synthetic", {"bpm": 170.0, "key": "C major"})
    )
    assert gate(run(snaps, labels, th), "G5").ok  # OCTAVE_AMBIGUOUS caps it at yellow


# ---------------------------------------------------------------------------------------------- G6


def test_g6_fails_when_scorer_drops_a_level(th, monkeypatch):
    import crate_capture.golden.eval as ev_mod

    real = ev_mod.score_snapshot

    def broken(s, th, **kw):
        r = real(s, th, **kw)
        if s.clip_id == "g/right_000":
            del r["level"]
        return r

    monkeypatch.setattr(ev_mod, "score_snapshot", broken)
    snaps, labels = corpus(1)
    with pytest.raises(KeyError):  # the clip can't even be judged; the CLI maps this to exit 2
        run(snaps, labels, th)


@pytest.mark.parametrize("path,val", [("level", None), ("level", "Green"), ("level", "orange"), ("level", 0)])
def test_g6_level_values(th, monkeypatch, path, val):
    import crate_capture.golden.eval as ev_mod

    real = ev_mod.score_snapshot

    def broken(s, th, **kw):
        r = real(s, th, **kw)
        if s.clip_id == "g/right_000":
            r[path] = val
        return r

    monkeypatch.setattr(ev_mod, "score_snapshot", broken)
    snaps, labels = corpus(1)
    ev = run(snaps, labels, th)
    assert not gate(ev, "G6").ok


@pytest.mark.parametrize("dim", ["bpm", "key", "downbeat", "system"])
def test_g6_sub_block_levels(th, dim):
    snaps, _ = corpus(1)
    from crate_capture.golden.eval import score_snapshot

    r = score_snapshot(snaps[0], th)
    assert level_problems(r) == []
    del r[dim]["level"]
    assert level_problems(r)


def test_g6_green_without_value_is_invalid(th):
    from crate_capture.golden.eval import score_snapshot

    r = score_snapshot(corpus(1)[0][0], th)
    r["bpm"]["value"] = None
    assert any("INVALID_RESULT" in p for p in level_problems(r))


def test_analysis_failed_snapshot_is_red_not_dropped(th):
    snaps, labels = corpus(1)
    snaps.append(snap("g/failed", None, STAMP))
    labels["g/failed"] = label("g/failed", 100.0, "C major")
    ev = run(snaps, labels, th)
    c = next(c for c in ev.clips if c.clip_id == "g/failed")
    assert c.level == "red" and "system:ANALYSIS_FAILED" in c.reasons() and gate(ev, "G6").ok


def test_scoring_crash_names_the_clip(th):
    snaps, labels = corpus(1)
    bad = signals()
    bad["downbeat"] = "nope"
    snaps.append(snap("g/crash", bad, STAMP))
    with pytest.raises(EvalError, match="g/crash"):
        run(snaps, labels, th)


# ---------------------------------------------------------------------------------------------- G7


def test_g7_accuracy_drop(th):
    snaps, labels = corpus(48, 2, synthetic=False)
    snaps.append(snap("synthetic/ok", signals(), STAMP, "synthetic", {"bpm": 100.0, "key": "C major"}))
    ids = {c.clip_id: {"set": "gold"} for c in snaps if c.set == "gold"}
    wg = [f"g/wrong_{i:03d}" for i in range(2)]
    # now key accuracy = 48/50 = 96%. Baseline 98% -> drop of exactly 2 points passes; 98.1% fails
    ok = run(
        snaps,
        labels,
        th,
        baseline=empty_baseline(clips=ids, wrong_green=wg, accuracy={"gold": {"bpm": 1.0, "key": 0.98}}),
    )
    assert gate(ok, "G7").ok
    bad = run(
        snaps,
        labels,
        th,
        baseline=empty_baseline(clips=ids, wrong_green=wg, accuracy={"gold": {"bpm": 1.0, "key": 0.981}}),
    )
    assert not gate(bad, "G7").ok and "gold:key" in gate(bad, "G7").clips


# ---------------------------------------------------------------------------------------- definitions


@pytest.mark.parametrize(
    "value,lab,off",
    [
        (100.0, 100.0, False),
        (102.0, 100.0, False),
        (102.00000000000001, 100, False),
        (102.01, 100, True),
        (98.0, 100.0, False),
        (97.99, 100.0, True),
        (174.0, 87.0, True),
        (87.0, 174.0, True),
        (43.5, 87.0, True),
        (120.0, 80.0, True),
        (None, 100.0, True),
        (float("nan"), 100.0, True),
    ],
)
def test_bpm_wrong(value, lab, off):
    assert bpm_off(value, lab) is off


def test_warp_bpm_off_counts_wrong(th):
    snaps, labels = corpus(1)
    from crate_capture.golden.eval import bpm_wrong, score_snapshot

    r = score_snapshot(snaps[0], th)
    assert not bpm_wrong(r, 100.0)
    r["bpm"]["warp_bpm"] = 103.0
    assert bpm_wrong(r, 100.0)


@pytest.mark.parametrize(
    "got,lab,wrong",
    [
        ("D minor", "D minor", False),
        ("F major", "D minor", True),
        ("D major", "D minor", True),
        ("A minor", "E minor", True),
        ("Db minor", "C# minor", False),
        ("Bb major", "A# major", False),
        ("F# major", "Gb major", False),
        (None, "C major", True),
        ("C major", "none", True),
        (None, "none", False),
    ],
)
def test_key_wrong(got, lab, wrong):
    assert key_wrong({"key": {"value": got}}, parse_key_label(lab, "t")) is wrong


def test_downbeat_wrong_on_green_is_wrong_green(th):
    snaps, labels = corpus(1)
    labels["g/right_000"] = label("g/right_000", 100.0, "C major", downbeat_ok=False)
    ev = run(snaps, labels, th)
    assert ev.ser() == (1, 1)


def test_partial_label_judged_on_labelled_part_only(th):
    snaps, labels = corpus(2)
    labels["g/right_000"] = label("g/right_000", 100.0, None)
    labels["g/right_001"] = label("g/right_001", None, "A minor")
    ev = run(snaps, labels, th)
    assert ev.ser() == (1, 2)


def test_orphan_label_is_an_error(th):
    snaps, labels = corpus(1)
    labels["g/nowhere"] = label("g/nowhere", 100.0, "C major")
    with pytest.raises(EvalError, match="orphan"):
        run(snaps, labels, th)


def _dups(th, ids_labels):
    snaps = [snap(cid, signals(), STAMP, audio_sha256="same") for cid, _ in ids_labels]
    snaps.append(snap("synthetic/ok", signals(), STAMP, "synthetic", {"bpm": 100.0, "key": "C major"}))
    labels = {cid: label(cid, 100.0, k) for cid, k in ids_labels if k}
    return run(snaps, labels, th)


def test_duplicate_keeps_labelled_wrong_green_even_when_it_sorts_second(th):
    """B1: g/a unlabelled, g/b labelled wrong; the labelled wrong-green copy survives."""
    ev = _dups(th, [("g/a", None), ("g/b", "A minor")])
    assert [c.clip_id for c in ev.gold] == ["g/b"] and ev.ser() == (1, 1)
    assert not ev.gate("G2").ok and any("duplicates" in w for w in ev.warnings)


def test_duplicate_disagreeing_labels_keep_the_wrong_copy(th):
    ev = _dups(th, [("g/a", "C major"), ("g/b", "A minor")])
    assert [c.clip_id for c in ev.gold] == ["g/b"] and ev.ser() == (1, 1)
    assert any("disagree" in w for w in ev.warnings)
    assert [c.clip_id for c in _dups(th, [("g/a", "A minor"), ("g/b", "C major")]).gold] == ["g/a"]


def test_duplicate_right_copies_count_once(th):
    ev = _dups(th, [("g/a", "C major"), ("g/b", "C major"), ("g/c", None)])
    assert [c.clip_id for c in ev.gold] == ["g/a"] and ev.ser() == (0, 1)


def test_metadata_comes_from_snapshot_not_labels(th):
    snaps, labels = corpus(1)
    a = run(snaps, labels, th, silver={})
    from crate_capture.golden.labels import SilverLabel

    b = run(snaps, labels, th, silver={"g/right_000": SilverLabel("g/right_000", "samplette", 50.0, None)})
    assert [c.result for c in a.clips] == [c.result for c in b.clips]


def test_thresholds_change_changes_levels(th):
    from crate_capture.golden.eval import with_thresholds

    snaps, labels = corpus(1)
    snaps[0] = snap("g/right_000", signals(drift=0.015), STAMP)
    assert run(snaps, labels, th).clips[0].level == "green"
    assert run(snaps, labels, with_thresholds(th, bpm={"drift_max": 0.01})).clips[0].level == "yellow"


@pytest.mark.parametrize("k,n", [(0, 30), (2, 40), (5, 100), (0, 1), (3, 7)])
def test_cp_upper_matches_scipy(k, n):
    from scipy.stats import beta

    assert cp_upper(k, n) == pytest.approx(beta.ppf(0.95, k + 1, n - k), abs=1e-6)


def test_cp_edges():
    assert cp_upper(0, 0) is None and cp_upper(5, 5) == 1.0
    assert cp_upper(0, 30) == pytest.approx(0.0950, abs=1e-4)


def test_secondary_never_changes_gates(th):
    snaps, labels = corpus(30)
    sec = [snap(f"ds/{i}", signals(), STAMP, "secondary", {"bpm": 50.0, "key": "A minor"}) for i in range(40)]
    a, b = run(snaps, labels, th), run(snaps, labels, th, secondary=sec)
    assert [g.line() for g in a.gates] == [g.line() for g in b.gates] and len(b.secondary) == 40
