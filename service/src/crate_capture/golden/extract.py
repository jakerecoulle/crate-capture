"""``crate-golden snapshot``: run the real estimators on files and append snapshot rows (local only)."""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

from . import snapshot as sn


def run(kind: str, src: Path, out: Path, *, tempo_root: Path | None = None, limit: int | None = None) -> int:
    """``kind``: ``synthetic`` (a make.py output dir) or ``giantsteps`` (the giantsteps_key root).

    Writes incrementally: rows already in ``out`` with the current stamp are skipped, so an interrupted run
    resumes. Progress goes to stderr."""
    sn.refuse_on_ci()
    from crate_capture.estimators.signals import load_models

    models = load_models()
    if kind == "synthetic":
        items, set_, any_fmt = list(sn.iter_synthetic(src)), "synthetic", False
    elif kind == "giantsteps":
        items, set_, any_fmt = list(sn.iter_giantsteps(src, tempo_root)), "secondary", True
    else:
        raise ValueError(f"unknown snapshot kind {kind!r}")
    if limit:
        items = items[:limit]
    existing = sn.read_snapshots(out, missing_ok=True)
    stamp = {**models.stamp, "segmenter": sn.SEGMENTER_NONE, "estimators_code": sn.estimators_code_hash()}
    done = {s.clip_id for s in existing if s.stamp == stamp}
    new: list[sn.Snapshot] = []
    t0 = time.perf_counter()
    for i, (path, cid, truth) in enumerate(items, 1):
        if cid in done:
            continue
        try:
            s = sn.extract_file(path, cid, set_, models=models, truth=truth, any_format=any_fmt)
        except Exception as exc:  # a decode failure is recorded as a failed analysis, never dropped
            print(json.dumps({"clip_id": cid, "error": repr(exc)}), file=sys.stderr, flush=True)
            s = sn.Snapshot(cid, set_, stamp, None, 0.0, truth=dict(truth))
        new.append(s)
        if len(new) % 20 == 0:
            sn.write_snapshots(out, sn.merge_snapshots(existing, new))
        print(f"[{i}/{len(items)}] {cid} {time.perf_counter() - t0:.0f}s", file=sys.stderr, flush=True)
    return sn.write_snapshots(out, sn.merge_snapshots(existing, new))
