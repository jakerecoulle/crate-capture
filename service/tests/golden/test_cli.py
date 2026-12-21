"""CLI, files, mutation test, report and the committed corpus (test plan F11 E*, MT*, LB*, RP*, W*)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from crate_capture.golden import cli
from crate_capture.golden import labels as lb
from crate_capture.golden.eval import score_snapshot
from crate_capture.golden.snapshot import pinned_stamp, read_snapshots, write_snapshots
from crate_capture.scoring import load_thresholds

from .conftest import write_labels
from .crafted import known_wrong, signals, snap

HERE = Path(__file__).parent
SERVICE = HERE.parents[1]
GOLDEN = SERVICE / "golden"
MUTANT = HERE / "mutant_thresholds.toml"
KW = [
    "--snapshots",
    str(HERE / "known_wrong.jsonl"),
    "--labels",
    str(HERE / "known_wrong_labels.csv"),
    "--baseline",
    str(HERE / "known_wrong_baseline.json"),
    "--silver",
    str(HERE / "none.csv"),
]


def golden_copy(tmp_path: Path) -> Path:
    d = tmp_path / "golden"
    d.mkdir()
    for f in ("snapshots.jsonl", "labels.csv", "silver.csv", "baseline.json", "BASELINE.sha256"):
        shutil.copy(GOLDEN / f, d / f)
    return d


def rehash(d: Path) -> Path:
    """What an author does after a deliberate corpus edit in a test (accept would also re-bless)."""
    lb.write_corpus_sha(d)
    return d


# -------------------------------------------------------------------------------------- mutation test


def test_mutant_loads_through_strict_loader():
    t = load_thresholds(MUTANT)
    assert t.version == "mutant-accept-all" and t.key.margin_min == 0.0


def test_known_wrong_is_current_and_big_enough():
    rows = read_snapshots(HERE / "known_wrong.jsonl")
    assert len(rows) >= 30 and all(r.stamp == pinned_stamp() for r in rows), "run make_known_wrong"
    ids = {r.clip_id for r in rows}
    assert {"kw/relative_0", "kw/parallel_0", "kw/fifth_0", "kw/octave_0"} <= ids
    assert sorted(s.clip_id for s, _ in known_wrong(pinned_stamp())) == sorted(ids)


def test_known_wrong_all_green_under_mutant_and_none_under_production():
    mut, prod = load_thresholds(MUTANT), load_thresholds()
    rows = read_snapshots(HERE / "known_wrong.jsonl")
    assert all(score_snapshot(s, mut)["level"] == "green" for s in rows)  # MT02: not vacuous
    assert all(score_snapshot(s, prod)["level"] != "green" for s in rows)  # MT07: catch rate 100%


def test_mutation_run_fails_for_the_right_reason(capsys):
    code = cli.main(["eval", *KW, "--thresholds", str(MUTANT)])
    out = capsys.readouterr().out
    assert code == 1  # a gate failure, not a crash (2)
    assert "G3 FAIL" in out and "G2 FAIL" in out and "G1 PASS" in out and "G6 PASS" in out


def test_mutation_run_subprocess_exit_code():
    """What golden.yml runs: the console script exits non-zero."""
    r = subprocess.run(
        [sys.executable, "-m", "crate_capture.golden.cli", "eval", *KW, "--thresholds", str(MUTANT)],
        cwd=SERVICE,
        capture_output=True,
        text=True,
        env={**os.environ, "CRATE_CI": "1"},
    )
    assert r.returncode == 1 and "G3 FAIL" in r.stdout, r.stderr


def test_mutation_inputs_missing_is_exit_2(tmp_path):
    args = list(KW)
    args[1] = str(tmp_path / "nope.jsonl")
    assert cli.main(["eval", *args, "--thresholds", str(MUTANT)]) == 2


# ---------------------------------------------------------------------------------- committed corpus


def test_committed_corpus_passes(capsys, tmp_path):
    assert cli.main(["eval", "--json", str(tmp_path / "v.json")]) == 0
    v = json.loads((tmp_path / "v.json").read_text())
    assert v["verdict"] in ("pass", "provisional") and v["scored"] == v["snapshots"] > 0
    assert "provisional: insufficient evidence" in capsys.readouterr().out


def test_committed_snapshots_are_synthetic_and_cover_f4_list():
    rows = read_snapshots(GOLDEN / "snapshots.jsonl")
    ids = {r.clip_id for r in rows}
    for name in (
        "click_70_Amin",
        "click_85_Dmin",
        "click_92_Fmaj",
        "click_128_Cmaj",
        "click_140_Emin",
        "click_171.43_Bbmaj",
        "click_174_Cmaj",
    ):
        assert f"synthetic/{name}" in ids
    assert all(r.set in ("gold", "synthetic") for r in rows)


def test_committed_report_is_up_to_date(tmp_path):
    out = tmp_path / "r.md"
    assert cli.main(["report", "--out", str(out)]) == 0
    committed = (SERVICE.parent / "docs" / "calibration-report.md").read_text()
    head = committed.split("## Calibration proposal")[0].split("## Secondary datasets")[0]
    assert out.read_text().split("## Secondary datasets")[0] == head


# --------------------------------------------------------------------------------------- exit codes


def test_tampered_baseline_is_exit_2(tmp_path):
    d = golden_copy(tmp_path)
    b = json.loads((d / "baseline.json").read_text())
    b["wrong_green"] = ["x"]
    (d / "baseline.json").write_text(json.dumps(b))
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 2


def test_tampered_baseline_with_recomputed_sha_is_exit_2(tmp_path):
    """S1: editing wrong_green and re-hashing is caught by the change-log invariant."""
    d = golden_copy(tmp_path)
    b = json.loads((d / "baseline.json").read_text())
    b["wrong_green"] = ["g/hidden"]
    lb.write_baseline(d / "baseline.json", {k: v for k, v in b.items() if k != "sha256"})
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 2
    b["changes"] = [{"reason": "", "added_wrong_green": ["g/hidden"]}]
    lb.write_baseline(d / "baseline.json", {k: v for k, v in b.items() if k != "sha256"})
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 2  # a change needs a reason


def test_gold_row_without_audio_sha_rejected():
    from crate_capture.golden.snapshot import SnapshotError, from_row

    row = snap("g/x", signals(), pinned_stamp()).as_row()
    row["context"]["audio_sha256"] = None
    with pytest.raises(SnapshotError, match="audio_sha256"):
        from_row(row)


def test_accepted_exceptions_rendered(tmp_path):
    d = golden_copy(tmp_path)
    rows = read_snapshots(d / "snapshots.jsonl") + [snap("g/w", signals(), pinned_stamp())]
    write_snapshots(d / "snapshots.jsonl", rows)
    write_labels(d / "labels.csv", [{"clip_id": "g/w", "bpm_true": "100", "key_true": "A minor"}])
    assert cli.main(["accept", "--dir", str(d), "--force-with-reason", "label disputed"]) == 0
    out = tmp_path / "r.md"
    assert cli.main(["report", "--dir", str(d), "--out", str(out)]) == 0
    t = out.read_text()
    assert "## Accepted exceptions" in t and "label disputed" in t and "g/w" in t


def test_removed_clip_with_rehashed_baseline_fails(tmp_path):
    """Re-review R1: drop a clip, re-hash baseline.json only: BASELINE_MISMATCH."""
    d = golden_copy(tmp_path)
    rows = read_snapshots(d / "snapshots.jsonl")
    gone = rows[0].clip_id
    write_snapshots(d / "snapshots.jsonl", rows[1:])
    b = json.loads((d / "baseline.json").read_text())
    del b["clips"][gone]
    lb.write_baseline(d / "baseline.json", {k: v for k, v in b.items() if k != "sha256"})
    lb.read_baseline(d / "baseline.json")  # the self-sha alone is satisfied
    assert cli.main(["eval", "--dir", str(d)]) == 2
    with pytest.raises(lb.LabelError, match="BASELINE_MISMATCH"):
        lb.check_corpus_sha(d)


@pytest.mark.parametrize("name", ["snapshots.jsonl", "labels.csv", "silver.csv", "baseline.json"])
def test_any_corpus_edit_is_baseline_mismatch(tmp_path, name):
    d = golden_copy(tmp_path)
    with (d / name).open("a") as f:
        f.write("\n")
    assert cli.main(["eval", "--dir", str(d)]) == 2


def test_missing_sha_file_is_exit_2(tmp_path):
    d = golden_copy(tmp_path)
    (d / "BASELINE.sha256").unlink()
    assert cli.main(["eval", "--dir", str(d)]) == 2


def test_accept_rewrites_sha_file(tmp_path):
    d = golden_copy(tmp_path)
    write_labels(d / "labels.csv", [])
    with (d / "labels.csv").open("a") as f:
        f.write("\n")
    assert cli.main(["eval", "--dir", str(d)]) == 2
    assert cli.main(["accept", "--dir", str(d)]) == 0
    assert cli.main(["eval", "--dir", str(d)]) == 0


def test_committed_sha_matches_committed_corpus():
    lb.check_corpus_sha(GOLDEN)


@pytest.mark.parametrize("content", ["", "{", '{"schema": "baseline/1"}'])
def test_bad_baseline_is_exit_2(tmp_path, content):
    d = golden_copy(tmp_path)
    (d / "baseline.json").write_text(content)
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 2


def test_missing_baseline_is_exit_2(tmp_path):
    d = golden_copy(tmp_path)
    (d / "baseline.json").unlink()
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 2


def test_header_only_labels_is_provisional_exit_0(tmp_path):
    d = golden_copy(tmp_path)
    assert cli.main(["eval", "--dir", str(d)]) == 0


def test_orphan_label_exit_2(tmp_path):
    d = golden_copy(tmp_path)
    write_labels(d / "labels.csv", [{"clip_id": "nope", "bpm_true": "100"}])
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 2


# ------------------------------------------------------------------------------------- labels files


@pytest.mark.parametrize(
    "row",
    [
        {"bpm_true": "0"},
        {"bpm_true": "-5"},
        {"bpm_true": "nan"},
        {"bpm_true": "401"},
        {"bpm_true": "87,0"},
        {"bpm_true": "87 BPM"},
        {"key_true": "H minor"},
        {"key_true": "D dorian"},
        {"key_true": "D"},
        {"key_true": "C major / A minor"},
        {"source": "Gold"},
        {"source": "user "},
        {"source": "samplette"},
        {"labeled_at": ""},
        {"labeled_at": "yesterday"},
        {"downbeat_ok": "yes"},
        {},
    ],
)
def test_bad_label_rows_rejected(tmp_path, row):
    p = write_labels(
        tmp_path / "labels.csv", [{"clip_id": "c", "bpm_true": "100", **row} if row else {"clip_id": "c"}]
    )
    with pytest.raises(lb.LabelError):
        lb.read_labels(p)


def test_label_parsing_hazards(tmp_path):
    p = tmp_path / "labels.csv"
    p.write_bytes(
        "\ufeffclip_id,source,bpm_true,key_true,downbeat_ok,labeled_at\r\n"
        '"a,1",user,87.5,Dm,true,2026-12-21T10:00:00Z\r\n'
        "b,audit,,none,,2026-12-21\r\n"
        "c,label_page,120,C# minor,false,2026-12-21T10:00:00+01:00\r\n\r\n".encode()
    )
    ls = lb.read_labels(p)
    assert set(ls.labels) == {"a,1", "b", "c"}
    assert ls.labels["a,1"].key.name == "D minor" and ls.labels["b"].key == "none"
    assert ls.labels["c"].key.name == "Db minor" and ls.labels["c"].downbeat_ok is False


def test_duplicate_labels_latest_wins_with_warning(tmp_path):
    p = write_labels(
        tmp_path / "l.csv",
        [
            {"clip_id": "c", "bpm_true": "87", "labeled_at": "2026-12-21T10:00:00Z"},
            {"clip_id": "c", "bpm_true": "174", "labeled_at": "2026-12-22T10:00:00Z", "source": "review"},
            {"clip_id": "d", "bpm_true": "90"},
            {"clip_id": "d", "bpm_true": "90"},
        ],
    )
    ls = lb.read_labels(p)
    assert ls.labels["c"].bpm == 174.0 and len(ls.warnings) == 1 and ls.labels["d"].bpm == 90.0


def test_wrong_header_rejected(tmp_path):
    p = tmp_path / "l.csv"
    p.write_text("clip,source\n")
    with pytest.raises(lb.LabelError):
        lb.read_labels(p)


def test_silver_never_changes_the_exit_code(tmp_path):
    d = golden_copy(tmp_path)
    (d / "silver.csv").write_text("clip_id,source,bpm,key\nsynthetic/click_128_Cmaj,samplette,64,A minor\n")
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 0
    (d / "silver.csv").write_text("clip_id,source,bpm,key\nx,user,64,A minor\n")
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 2


# ----------------------------------------------------------------------------------------- accept


def test_accept_refuses_new_wrong_green_without_reason(tmp_path, capsys):
    d = golden_copy(tmp_path)
    stamp = pinned_stamp()
    rows = read_snapshots(d / "snapshots.jsonl") + [snap("g/w", signals(), stamp)]
    write_snapshots(d / "snapshots.jsonl", rows)
    write_labels(d / "labels.csv", [{"clip_id": "g/w", "bpm_true": "100", "key_true": "A minor"}])
    rehash(d)
    assert cli.main(["eval", "--dir", str(d)]) == 1
    before = (d / "baseline.json").read_text()
    assert cli.main(["accept", "--dir", str(d)]) == 1
    assert "NEWLY WRONG-GREEN: 1" in capsys.readouterr().out
    assert (d / "baseline.json").read_text() == before
    assert cli.main(["accept", "--dir", str(d), "--force-with-reason", "label under review"]) == 0
    b = json.loads((d / "baseline.json").read_text())
    assert b["wrong_green"] == ["g/w"] and b["changes"][-1]["reason"] == "label under review"
    assert cli.main(["eval", "--dir", str(d)]) == 0


def test_accept_refuses_when_g1_fails(tmp_path):
    d = golden_copy(tmp_path)
    rows = [
        snap(r.clip_id, r.signals, {**r.stamp, "skey": "x"}, r.set, r.truth)
        for r in read_snapshots(d / "snapshots.jsonl")
    ]
    write_snapshots(d / "snapshots.jsonl", rows)
    assert cli.main(["accept", "--dir", str(d)]) == 2  # STALE_SNAPSHOTS
    assert cli.main(["eval", "--dir", str(d)]) == 2


def test_accept_is_deterministic(tmp_path):
    d = golden_copy(tmp_path)
    assert cli.main(["accept", "--dir", str(d)]) == 0
    assert (d / "baseline.json").read_text() == (GOLDEN / "baseline.json").read_text()


# ----------------------------------------------------------------------------------------- report


SECTIONS = [
    "## Header",
    "## Gate verdicts",
    "## Wrong-and-green clips",
    "## Per-class counts",
    "## Silent-error rate",
    "## False-alarm rate",
    "## Calibration table",
    "## Counts per reason",
    "## Per label source",
    "## Regression gates",
    "## Synthetic fixtures",
    "## Silver",
    "## Secondary datasets",
]


def test_report_sections_and_determinism(tmp_path):
    a, b = tmp_path / "a.md", tmp_path / "b.md"
    assert cli.main(["report", "--out", str(a)]) == 0
    assert cli.main(["report", "--out", str(b)]) == 0
    text = a.read_text()
    assert text == b.read_text()
    pos = [text.index(s) for s in SECTIONS]
    assert pos == sorted(pos)
    assert "provisional: insufficient evidence" in text and "Clopper-Pearson" in text
    assert str(Path.home()) not in text and "/tmp" not in text


def test_report_shows_failing_gate_and_override(tmp_path):
    out = tmp_path / "r.md"
    cli.main(["report", *KW, "--thresholds", str(MUTANT), "--out", str(out)])
    t = out.read_text()
    assert "**FAIL**" in t and "OVERRIDE" in t and "kw/relative_0" in t


# --------------------------------------------------------------------------------------------- CI


def test_snapshot_refused_on_ci(monkeypatch, tmp_path):
    monkeypatch.setenv("CRATE_CI", "1")
    with pytest.raises(RuntimeError, match="CRATE_CI"):
        from crate_capture.golden.snapshot import extract_file

        extract_file(tmp_path / "x.wav", "x", "gold", models=None)


def test_eval_imports_no_models():
    code = (
        "import sys; from crate_capture.golden import cli; "
        "cli.main(['eval']); "
        "bad = [m for m in ('torch', 'essentia', 'skey', 'beat_this', 'nnAudio') if m in sys.modules]; "
        "print(bad); sys.exit(1 if bad else 0)"
    )
    r = subprocess.run(
        [sys.executable, "-c", code],
        cwd=SERVICE,
        capture_output=True,
        text=True,
        env={**os.environ, "CRATE_CI": "1"},
    )
    assert r.returncode == 0, r.stdout + r.stderr


def test_estimator_params_match_thresholds_file():
    from crate_capture.estimators import params

    th = load_thresholds()
    assert params.params()["bpm"] == {
        "bpm_min": th.estimators.bpm.bpm_min,
        "bpm_max": th.estimators.bpm.bpm_max,
    }
    assert params.params()["key"]["window_s"] == th.estimators.key.window_s


def test_pinned_essentia_version_matches_module():
    pytest.importorskip("essentia")
    import essentia

    assert pinned_stamp()["essentia"] == essentia.__version__
