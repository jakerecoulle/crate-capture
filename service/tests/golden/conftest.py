from __future__ import annotations

import csv
from pathlib import Path

import pytest

from crate_capture.golden import labels as lb
from crate_capture.golden.eval import evaluate
from crate_capture.golden.labels import Label, parse_key_label
from crate_capture.scoring import load_thresholds

from .crafted import signals, snap

STAMP = {
    "beat_this": "bt",
    "skey": "sk",
    "essentia": "es",
    "segmenter": "none",
    "signals_schema": "signals/1",
    "estimators_code": "abc",
}
AT = "2026-12-21T00:00:00Z"


@pytest.fixture(scope="session")
def th():
    return load_thresholds()


def label(cid, bpm=None, key=None, downbeat_ok=None, source="user", at=AT) -> Label:
    return Label(cid, source, bpm, parse_key_label(key, "t") if key else None, downbeat_ok, at)


def empty_baseline(**kw):
    return {"stamp": dict(STAMP), "clips": {}, "wrong_green": [], "accuracy": {}, "changes": [], **kw}


def corpus(n_right=0, n_wrong=0, n_yellow=0, n_unlabelled=0, *, synthetic=True, fill_to=0):
    """``fill_to``: add right-but-yellow labelled clips until there are that many labelled gold clips."""
    n_yellow = max(n_yellow, fill_to - n_right - n_wrong)
    snaps, labels = [], {}
    for i in range(n_right):
        cid = f"g/right_{i:03d}"
        snaps.append(snap(cid, signals(), STAMP))
        labels[cid] = label(cid, 100.0, "C major")
    for i in range(n_wrong):
        cid = f"g/wrong_{i:03d}"
        snaps.append(snap(cid, signals(), STAMP))
        labels[cid] = label(cid, 100.0, "A minor")  # relative: wrong
    for i in range(n_yellow):
        cid = f"g/yellow_{i:03d}"
        snaps.append(snap(cid, signals(margin=0.05), STAMP))
        labels[cid] = label(cid, 100.0, "C major")
    for i in range(n_unlabelled):
        snaps.append(snap(f"g/unl_{i:03d}", signals(), STAMP))
    if synthetic:
        snaps.append(snap("synthetic/ok", signals(), STAMP, "synthetic", {"bpm": 100.0, "key": "C major"}))
    return snaps, labels


def run(snaps, labels, th, baseline=None, **kw):
    return evaluate(snaps, labels, baseline or empty_baseline(), th, pinned=dict(STAMP), **kw)


def write_labels(path: Path, rows: list[dict]) -> Path:
    with path.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=lb.LABEL_COLUMNS)
        w.writeheader()
        for r in rows:
            w.writerow(
                {"downbeat_ok": "", "labeled_at": AT, "source": "user", "bpm_true": "", "key_true": "", **r}
            )
    return path
