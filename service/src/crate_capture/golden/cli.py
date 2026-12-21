"""``crate-golden``: snapshot | eval | report | accept | calibrate | export (F17).

Exit codes: 0 pass (or provisional, with a warning), 1 a gate failed, 2 bad input or a crash. A crash is
never reported as a gate failure.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

from crate_capture.scoring import ThresholdsError, load_thresholds
from crate_capture.scoring.thresholds import default_path

from . import labels as lb
from . import snapshot as sn
from .eval import EvalError, Evaluation, baseline_body, evaluate

GOLDEN_DIR = Path(__file__).resolve().parents[3] / "golden"
DEFAULT_REPORT = Path(__file__).resolve().parents[4] / "docs" / "calibration-report.md"
EXIT_OK, EXIT_GATE, EXIT_ERROR = 0, 1, 2


def _common(p: argparse.ArgumentParser) -> None:
    p.add_argument(
        "--dir", type=Path, default=GOLDEN_DIR, help="golden folder (labels.csv, snapshots.jsonl, ...)"
    )
    p.add_argument("--snapshots", type=Path, help="default: DIR/snapshots.jsonl")
    p.add_argument("--labels", type=Path, help="default: DIR/labels.csv")
    p.add_argument("--silver", type=Path, help="default: DIR/silver.csv")
    p.add_argument("--baseline", type=Path, help="default: DIR/baseline.json")
    p.add_argument(
        "--thresholds", type=Path, help="default: the packaged thresholds.toml (else shown as OVERRIDE)"
    )
    p.add_argument("--secondary", type=Path, help="dataset snapshots (reported, never gated)")
    p.add_argument("--json", type=Path, help="write the machine-readable verdict here")


def _load(a: argparse.Namespace, *, bootstrap: bool = False, check_sha: bool = True) -> Evaluation:
    d = a.dir
    if check_sha and not (a.snapshots or a.labels or a.silver or a.baseline):
        lb.check_corpus_sha(d)  # the committed corpus: exit 2 BASELINE_MISMATCH on any uncommitted change
    th_path = a.thresholds or default_path()
    th = load_thresholds(th_path)
    th_sha = hashlib.sha256(Path(th_path).read_bytes()).hexdigest()
    snaps = sn.read_snapshots(a.snapshots or d / "snapshots.jsonl")
    ls = lb.read_labels(a.labels or d / "labels.csv")
    silver = lb.read_silver(a.silver or d / "silver.csv")
    pinned = sn.pinned_stamp()
    bpath = a.baseline or d / "baseline.json"
    if bootstrap and not bpath.exists():
        base: dict[str, Any] = {
            "stamp": pinned,
            "clips": {},
            "wrong_green": [],
            "accuracy": {},
            "changes": [],
        }
        bsha = None
    else:
        base = lb.read_baseline(bpath)
        bsha = base["sha256"]
    secondary = sn.read_snapshots(a.secondary) if a.secondary else None
    return evaluate(
        snaps,
        ls.labels,
        base,
        th,
        pinned=pinned,
        thresholds_sha=th_sha,
        thresholds_override=a.thresholds is not None
        and Path(a.thresholds).resolve() != default_path().resolve(),
        silver=silver,
        secondary=secondary,
        label_warnings=ls.warnings,
        baseline_sha=bsha,
    )


def _emit(ev: Evaluation, a: argparse.Namespace) -> None:
    for g in ev.gates:
        print(g.line())
        for c in g.clips[:20]:
            print(f"  {g.name}: {c}")
    k, n = ev.ser()
    print(
        f"scored {len(ev.clips)}/{ev.n_snapshots}; gold greens {n}, wrong {k}; verdict {ev.verdict.upper()}"
    )
    gha = os.environ.get("GITHUB_ACTIONS") == "true"
    if ev.provisional:
        msg = f"provisional: insufficient evidence; still needed: {ev.still_needed()}"
        print(f"::warning::{msg}" if gha else f"WARNING: {msg}")
    for w in ev.warnings:
        print(f"::warning::{w}" if gha else f"WARNING: {w}")
    if a.json:
        Path(a.json).write_text(json.dumps(ev.as_json(), indent=1, sort_keys=True) + "\n")
    summ = os.environ.get("GITHUB_STEP_SUMMARY")
    if summ:
        with open(summ, "a", encoding="utf-8") as f:
            f.write("### golden gate\n\n```\n" + "\n".join(g.line() for g in ev.gates) + "\n```\n")
            f.write(f"\nVerdict: **{ev.verdict.upper()}**\n\n")


def _write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _git_show_baseline(ref: str, d: Path) -> str | None:
    """BASELINE.sha256 as committed on ``ref`` (the PR base, or HEAD^ on a push); None if absent there."""
    import subprocess

    d = Path(d).resolve()
    top = subprocess.run(
        ["git", "-C", str(d), "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=False
    )
    if top.returncode != 0:
        raise EvalError(f"--base-ref needs a git checkout: {top.stderr.strip()}")
    rel = (d / lb.CORPUS_SHA_FILE).relative_to(Path(top.stdout.strip()).resolve()).as_posix()
    ok = subprocess.run(
        ["git", "-C", str(d), "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
        capture_output=True,
        text=True,
        check=False,
    )
    if ok.returncode != 0:
        raise EvalError(f"--base-ref {ref!r} is not a commit in this checkout (fetch it first)")
    r = subprocess.run(
        ["git", "-C", str(d), "show", f"{ref}:{rel}"], capture_output=True, text=True, check=False
    )
    return r.stdout if r.returncode == 0 else None


def cmd_eval(a: argparse.Namespace) -> int:
    ev = _load(a)
    if a.base_ref:
        from .eval import compare_with_base

        probs = compare_with_base(
            ev,
            lb.corpus_sha(a.dir),
            _git_show_baseline(a.base_ref, a.dir),
            require_unchanged=a.require_unchanged,
        )
        if probs:
            _emit(ev, a)
            raise EvalError("; ".join(probs))
    _emit(ev, a)
    if a.report:
        from .report import render

        _write_atomic(a.report, render(ev))
    return EXIT_OK if ev.ok else EXIT_GATE


def cmd_report(a: argparse.Namespace) -> int:
    from .report import render

    ev = _load(a)
    extra = None
    if a.calibrate:
        if not ev.secondary:
            raise EvalError("--calibrate needs --secondary snapshots")
        from .calibrate import calibrate
        from .eval import select_rows

        rows, _stale = select_rows(sn.read_snapshots(a.secondary), ev.pinned)
        extra, proposal = calibrate(list(rows.values()), ev.thresholds)
        if a.proposal:
            Path(a.proposal).write_text(json.dumps(proposal, indent=1, sort_keys=True) + "\n")
    _write_atomic(a.out, render(ev, extra=extra))
    _emit(ev, a)
    print(f"report written to {a.out}")
    return EXIT_OK


def cmd_accept(a: argparse.Namespace) -> int:
    ev = _load(a, bootstrap=a.init, check_sha=False)  # accept is what re-blesses a changed corpus
    hard = [g for g in ev.gates if not g.ok and g.name not in ("G2", "G7")]
    if hard:
        for g in hard:
            print(f"refused: {g.line()}", file=sys.stderr)
        return EXIT_GATE
    bpath = a.baseline or a.dir / "baseline.json"
    old = lb.read_baseline(bpath) if bpath.exists() else {"changes": []}
    g2, g7 = ev.gate("G2"), ev.gate("G7")
    added = [c for c in g2.clips if not c.startswith("removed:")]
    removed = [c.removeprefix("removed:") for c in g2.clips if c.startswith("removed:")]
    drops = list(g7.clips)
    changes = list(old.get("changes", []))
    if added or removed or drops:
        print(f"NEWLY WRONG-GREEN: {len(added)} {added}")
        print(f"REMOVED: {len(removed)} {removed}")
        print(f"ACCURACY DROPS: {drops}")
        if not a.force_with_reason:
            print("refused: pass --force-with-reason 'why' to bake these into the baseline", file=sys.stderr)
            return EXIT_GATE
        changes.append(
            {
                "reason": a.force_with_reason,
                "added_wrong_green": added,
                "removed": removed,
                "accuracy_drops": drops,
                "thresholds_version": ev.thresholds.version,
            }
        )
    sha = lb.write_baseline(bpath, baseline_body(ev, changes))
    if a.baseline is None:
        from .eval import corpus_counts

        csha = lb.write_corpus_sha(a.dir, corpus_counts(ev))
        print(f"{lb.CORPUS_SHA_FILE} written ({csha[:16]}): the PR needs the golden-signoff label")
    print(f"baseline.json written ({len(ev.clips)} clips, sha256 {sha[:16]})")
    return EXIT_OK


def cmd_snapshot(a: argparse.Namespace) -> int:
    from .extract import run

    n = run(a.kind, a.src.expanduser(), a.out, tempo_root=a.tempo_root, limit=a.limit)
    print(f"wrote {n} rows to {a.out}")
    return EXIT_OK


def cmd_calibrate(a: argparse.Namespace) -> int:
    from .calibrate import calibrate

    th = load_thresholds(a.thresholds or default_path())
    from .eval import select_rows

    rows, _stale = select_rows(sn.read_snapshots(a.secondary), sn.pinned_stamp())
    lines, proposal = calibrate(list(rows.values()), th)
    print("\n".join(lines))
    if a.proposal:
        Path(a.proposal).write_text(json.dumps(proposal, indent=1, sort_keys=True) + "\n")
    return EXIT_OK


def cmd_export(a: argparse.Namespace) -> int:
    from crate_capture.config import load_config

    from .export import check_target, run_export

    cfg = load_config()
    out = check_target(a.out or GOLDEN_DIR, library=cfg.library_dir)
    rep = run_export(a.db or cfg.db_path, out, dry_run=a.dry_run)
    print("\n".join(rep.lines()))
    if rep.written:
        print(
            f"next: crate-golden eval --dir {out}; crate-golden accept (golden-signoff) to bless the corpus"
        )
    return EXIT_OK


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="crate-golden", description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("eval", help="score the committed snapshots and run gates G1-G7")
    _common(e)
    e.add_argument("--report", type=Path, help="also write the markdown report here")
    e.add_argument(
        "--base-ref", help="compare the corpus with BASELINE.sha256 on this git ref (CI: PR base / HEAD^)"
    )
    e.add_argument(
        "--require-unchanged",
        action="store_true",
        help="with --base-ref: a changed corpus or fewer gold greens is exit 2 (PR without golden-signoff)",
    )
    r = sub.add_parser("report", help="write docs/calibration-report.md (always exit 0 unless input is bad)")
    _common(r)
    r.add_argument("--out", type=Path, default=DEFAULT_REPORT)
    r.add_argument("--calibrate", action="store_true", help="append the threshold sweep (needs --secondary)")
    r.add_argument("--proposal", type=Path, help="write the proposal JSON here")
    c = sub.add_parser("accept", help="rewrite baseline.json from the current evaluation")
    _common(c)
    c.add_argument("--force-with-reason", help="bake in new wrong-greens, removals or accuracy drops")
    c.add_argument("--init", action="store_true", help="allow creating baseline.json")
    s = sub.add_parser("snapshot", help="run the real estimators on files (local only, refused on CI)")
    s.add_argument("kind", choices=["synthetic", "giantsteps"])
    s.add_argument("src", type=Path)
    s.add_argument("--out", type=Path, required=True)
    s.add_argument("--tempo-root", type=Path)
    s.add_argument("--limit", type=int)
    k = sub.add_parser(
        "calibrate", help="sweep tunable thresholds on labelled dataset snapshots; propose only"
    )
    k.add_argument("--secondary", type=Path, required=True)
    k.add_argument("--thresholds", type=Path)
    k.add_argument("--proposal", type=Path)
    x = sub.add_parser(
        "export", help="F17: reviews in the service DB -> labels.csv, silver.csv, snapshots.jsonl"
    )
    x.add_argument("--db", type=Path, help="default: the service's state.sqlite (read-only)")
    x.add_argument("--out", type=Path, help="target folder (default: the repo's service/golden)")
    x.add_argument("--dry-run", action="store_true", help="print the counts, write nothing")
    return ap


def main(argv: list[str] | None = None) -> int:
    a = build_parser().parse_args(argv)
    fn = {
        "eval": cmd_eval,
        "report": cmd_report,
        "accept": cmd_accept,
        "snapshot": cmd_snapshot,
        "calibrate": cmd_calibrate,
        "export": cmd_export,
    }[a.cmd]
    try:
        return fn(a)
    except (EvalError, lb.LabelError, sn.SnapshotError, ThresholdsError, OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return EXIT_ERROR


if __name__ == "__main__":
    sys.exit(main())
