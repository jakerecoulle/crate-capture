"""Base-branch comparison (F11 assurance rulings 1-3): the PR cannot rewrite both the data and its own sha."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from crate_capture.golden import cli
from crate_capture.golden import labels as lb
from crate_capture.golden.snapshot import pinned_stamp, read_snapshots, write_snapshots

from .conftest import write_labels
from .crafted import signals, snap
from .test_cli import golden_copy


def git(d: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(d), *args], check=True, capture_output=True)


@pytest.fixture
def repo(tmp_path):
    """A git repo whose base commit holds a golden corpus with 3 labelled gold songs (accepted, signed)."""
    d = golden_copy(tmp_path)
    git(tmp_path, "init", "-q", "-b", "main")
    git(tmp_path, "config", "user.email", "t@example.invalid")
    git(tmp_path, "config", "user.name", "t")
    st = pinned_stamp()
    rows = read_snapshots(d / "snapshots.jsonl") + [snap(f"g/{i}", signals(), st) for i in range(3)]
    write_snapshots(d / "snapshots.jsonl", rows)
    write_labels(
        d / "labels.csv", [{"clip_id": f"g/{i}", "bpm_true": "100", "key_true": "C major"} for i in range(3)]
    )
    assert cli.main(["accept", "--dir", str(d)]) == 0
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-qm", "base")
    return d


def ev(d: Path, *extra: str) -> int:
    return cli.main(["eval", "--dir", str(d), "--base-ref", "HEAD", *extra])


def test_unchanged_corpus_passes(repo):
    assert ev(repo, "--require-unchanged") == 0


def test_drop_all_labels_and_rehash_fails(repo, capsys):
    write_labels(repo / "labels.csv", [])
    assert cli.main(["accept", "--dir", str(repo)]) == 0  # the PR re-blesses its own copy ...
    assert cli.main(["eval", "--dir", str(repo)]) == 0  # ... so the local sha check alone passes
    assert ev(repo) == 2  # but the base branch still has 3 labels: LABELS_DECREASED, even with sign-off
    assert "LABELS_DECREASED" in capsys.readouterr().err
    assert ev(repo, "--require-unchanged") == 2


def test_forged_baseline_and_rehash_fails(repo, capsys):
    import json

    b = json.loads((repo / "baseline.json").read_text())
    b["wrong_green"] = ["g/0"]
    b["changes"] = [{"reason": "forged", "added_wrong_green": ["g/0"]}]
    lb.write_baseline(repo / "baseline.json", {k: v for k, v in b.items() if k != "sha256"})
    lb.write_corpus_sha(repo, {"gold_labelled": 3})
    assert cli.main(["eval", "--dir", str(repo)]) == 0  # self-consistent forgery
    assert ev(repo, "--require-unchanged") == 2
    assert "BASELINE_CHANGED" in capsys.readouterr().err


def test_signed_off_change_with_more_labels_passes(repo):
    st = pinned_stamp()
    write_snapshots(
        repo / "snapshots.jsonl", read_snapshots(repo / "snapshots.jsonl") + [snap("g/new", signals(), st)]
    )
    write_labels(
        repo / "labels.csv",
        [{"clip_id": f"g/{i}", "bpm_true": "100", "key_true": "C major"} for i in (0, 1, 2, "new")],
    )
    assert cli.main(["accept", "--dir", str(repo)]) == 0
    assert ev(repo, "--require-unchanged") == 2  # no label: BASELINE_CHANGED
    assert ev(repo) == 0  # golden-signoff: allowed, counts went up


def test_fewer_greens_needs_signoff(repo, capsys):
    rows = [r for r in read_snapshots(repo / "snapshots.jsonl") if r.clip_id != "g/0"]
    rows.append(snap("g/0", signals(margin=0.05), pinned_stamp()))  # same label, now yellow
    write_snapshots(repo / "snapshots.jsonl", rows)
    assert cli.main(["accept", "--dir", str(repo)]) == 0
    assert ev(repo, "--require-unchanged") == 2
    assert "GREENS_DECREASED" in capsys.readouterr().err
    assert ev(repo) == 0


def test_base_without_baseline_file_is_a_change(repo):
    git(repo.parent, "rm", "-q", "--cached", "golden/BASELINE.sha256")
    git(repo.parent, "commit", "-qm", "drop")
    assert ev(repo, "--require-unchanged") == 2


def test_unknown_base_ref_is_exit_2(repo):
    assert cli.main(["eval", "--dir", str(repo), "--base-ref", "nope"]) == 2


@pytest.mark.parametrize("env", [{"CRATE_CI": "1"}, {"GITHUB_ACTIONS": "true"}, {"CI": "true"}])
def test_snapshot_refused_under_any_ci_marker(monkeypatch, tmp_path, env):
    from crate_capture.golden.snapshot import extract_file

    for k in ("CRATE_CI", "GITHUB_ACTIONS", "CI"):
        monkeypatch.delenv(k, raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    with pytest.raises(RuntimeError, match="refused on CI"):
        extract_file(tmp_path / "x.wav", "x", "gold", models=None)
