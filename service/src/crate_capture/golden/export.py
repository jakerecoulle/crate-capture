"""``crate-golden export`` (F17): reviews -> ``labels.csv`` (gold), ``silver.csv``, ``snapshots.jsonl``.

Truth only from a human answer (T06): a gold row exists only for a stored review with a non-skip verdict,
resolved to absolute values against what the user was shown (A14). Silver comes from Samplette metadata only
and never becomes gold (T07). Signals are copied from the stored result: nothing is re-extracted (T80).

Safety:
- The database is opened read-only and the library is only read (``clip.wav`` for its sha).
- A clip is written only if its stored analysis carries the full estimator stamp and that stamp is the
  pinned one; otherwise it is listed as stale (a stale or orphan row makes ``crate-golden eval`` exit 2).
- Files are written as ``.part``, re-read with F11's strict readers, then renamed (labels last).
- Never writes ``baseline.json``, ``BASELINE.sha256`` or thresholds (T09): that is ``crate-golden accept``.
- The default target is the repo's ``service/golden``; anything else needs ``--out``. The library and any
  Ableton folder are refused (T86).
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import sqlite3
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from crate_capture import reviews as rv
from crate_capture.scoring.keys import parse_key

from . import labels as lb
from . import snapshot as sn

MIN_GREENS = 30
_FORBIDDEN_PARTS = (("Music", "Ableton"), ("Library", "Preferences", "Ableton"))


class ExportError(ValueError):
    """Bad input or an unsafe target (exit 2)."""


@dataclass
class ExportReport:
    gold_rows: int = 0
    gold_greens_bpm: int = 0
    gold_greens_key: int = 0
    silver_rows: int = 0
    snapshots: int = 0
    reviews: int = 0
    unresolved: list[str] = field(default_factory=list)
    unmatched: list[str] = field(default_factory=list)
    stale: list[str] = field(default_factory=list)
    no_signals: list[str] = field(default_factory=list)
    conflicts: list[str] = field(default_factory=list)
    dropped_downbeat: list[str] = field(default_factory=list)
    written: bool = False

    def lines(self) -> list[str]:
        out = [
            f"reviews read: {self.reviews}",
            f"gold rows: {self.gold_rows}",
            f"gold greens (stored level): bpm {self.gold_greens_bpm} of {MIN_GREENS} needed, "
            f"key {self.gold_greens_key} of {MIN_GREENS} needed (a count, not a calibration claim)",
            f"silver rows: {self.silver_rows}",
            f"snapshots: {self.snapshots}",
            f"unresolved verdicts (wrong without a value): {len(self.unresolved)}",
            f"unmatched reviews (no capture / path not in the library): {len(self.unmatched)}",
            f"stale or unstamped analyses (not exported): {len(self.stale)}",
            f"failed analyses (no signals, not exported): {len(self.no_signals)}",
            f"conflicting answers (latest wins): {len(self.conflicts)}",
            f"downbeat answers dropped (judged on another analysis): {len(self.dropped_downbeat)}",
        ]
        for name in ("unresolved", "unmatched", "stale", "no_signals", "conflicts", "dropped_downbeat"):
            for x in getattr(self, name)[:20]:
                out.append(f"  {name}: {x}")
        out.append("written" if self.written else "dry run: nothing written")
        return out


# --------------------------------------------------------------------------------------------- safety


def check_target(out: Path, *, library: Path | None, home: Path | None = None) -> Path:
    out = out.expanduser()
    if not out.is_dir():
        raise ExportError(f"{out}: not a directory")
    real = out.resolve()
    if library is not None:
        lib = library.expanduser().resolve()
        if real == lib or lib in real.parents:
            raise ExportError(f"{out} is inside the capture library {lib}: refusing")
    parts = real.parts
    for bad in _FORBIDDEN_PARTS:
        for i in range(len(parts) - len(bad) + 1):
            if parts[i : i + len(bad)] == bad:
                raise ExportError(f"{out} is inside an Ableton folder: refusing")
    if not os.access(real, os.W_OK):
        raise ExportError(f"{out}: not writable")
    return real


# ------------------------------------------------------------------------------------------- helpers


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _fmt_bpm(v: float) -> str:
    s = f"{v:.3f}".rstrip("0").rstrip(".")
    return s


def stamp_of(result: dict[str, Any]) -> dict[str, str] | None:
    """The estimator stamp of a stored analysis: ``analyzer_version`` plus ``signals.estimators``. None
    unless all six stamp keys are present (F12 must stamp ``estimators_code`` too)."""
    av = result.get("analyzer_version") or {}
    est = (result.get("signals") or {}).get("estimators") or {}
    st = {k: str(v) for k, v in {**av, **est}.items() if k in sn.STAMP_KEYS and v is not None}
    return st if set(st) == set(sn.STAMP_KEYS) else None


def clip_sha(row: sqlite3.Row) -> str:
    """sha256 of ``clip.wav`` (F11 A12 dedupe); if it is gone, a stand-in from the buffer sha + region."""
    clip = Path(row["dir"]) / "clip.wav"
    if clip.is_file():
        return sn.sha256_file(clip)
    meta = json.loads(row["meta"])
    reg = meta.get("region") or {}
    return hashlib.sha256(
        f"{row['sha256']}:{reg.get('in_frame')}:{reg.get('out_frame')}".encode()
    ).hexdigest()


def clip_id_for(sha: str) -> str:
    return f"gold/{sha[:16]}"


def _silver_from_meta(meta: dict[str, Any]) -> tuple[float | None, str | None]:
    s = meta.get("samplette") or {}
    t = s.get("tempo")
    bpm = float(t) if isinstance(t, int | float) and not isinstance(t, bool) and 20 <= t <= 400 else None
    k = parse_key(s.get("key")) if isinstance(s.get("key"), str) else None
    return bpm, (k.name if k else None)


def _same_analysis(shown: dict[str, Any] | None, result: dict[str, Any]) -> bool:
    if not shown:
        return False
    return shown.get("analyzer_version") == result.get("analyzer_version") and shown.get(
        "anchor_s"
    ) == rv.anchor_s(result)


def _csv_text(columns: tuple[str, ...], rows: list[dict[str, str]]) -> str:
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=list(columns), lineterminator="\n")
    w.writeheader()
    for r in rows:
        w.writerow({c: r.get(c, "") for c in columns})
    return buf.getvalue()


def _read_rows(path: Path, columns: tuple[str, ...]) -> list[dict[str, str]]:
    if not path.is_file():
        return []
    reader = csv.DictReader(path.read_text(encoding="utf-8-sig").splitlines())
    if tuple(reader.fieldnames or ()) != columns:
        raise ExportError(f"{path.name}: unexpected header {reader.fieldnames}")
    return [r for r in reader if any((v or "").strip() for v in r.values())]


# --------------------------------------------------------------------------------------------- export


@dataclass
class _Dim:
    value: Any
    source: str
    at: float
    review_id: str


def _merge(
    reviews: list[tuple[float, str, dict]], result: dict[str, Any], clip: str, rep: ExportReport
) -> dict:
    """Latest answer per dimension over all reviews of a clip (oldest first in ``reviews``)."""
    dims: dict[str, _Dim] = {}
    seen: dict[str, set] = {}
    for at, rid, body in reviews:
        r = rv.resolve(body, body.get("_shown"))
        db = r.downbeat_ok
        if db is not None and not _same_analysis(body.get("_shown"), result):
            rep.dropped_downbeat.append(f"{clip} review {rid}")
            db = None
        for name, val in (("bpm", r.bpm), ("key", r.key), ("downbeat_ok", db)):
            if val is None:
                continue
            if val is rv.UNRESOLVED:
                rep.unresolved.append(f"{clip} {name} review {rid}")
            seen.setdefault(name, set()).add(repr(val))
            dims[name] = _Dim(val, rv.GOLD_SOURCE[body["source"]], at, rid)
    for name, vals in seen.items():
        if len(vals) > 1:
            rep.conflicts.append(f"{clip} {name}: {sorted(vals)} (latest wins)")
    return {k: d for k, d in dims.items() if d.value is not rv.UNRESOLVED}


def _usable(row: sqlite3.Row, pinned: dict[str, str]) -> bool:
    """True when this capture can supply the clip's snapshot: signals, pinned full stamp, clip length."""
    result = json.loads(row["result"])
    if result.get("signals") is None or not isinstance(row["clip_len_s"], int | float):
        return False
    stamp = stamp_of(result)
    return stamp is not None and sn.stamp_key(stamp) == sn.stamp_key(pinned)


def collect(conn: sqlite3.Connection, pinned: dict[str, str]) -> tuple[list, list, list, ExportReport]:
    """Build (snapshots, gold rows, silver rows, report) from the DB. Pure apart from reading clip.wav."""
    rep = ExportReport()
    caps = {r["capture_id"]: r for r in conn.execute("SELECT * FROM captures WHERE result IS NOT NULL")}
    by_cap: dict[str, list[tuple[float, str, dict]]] = {}
    for r in conn.execute(
        "SELECT review_id, capture_id, path, body, created_at FROM reviews ORDER BY created_at, rowid"
    ):
        rep.reviews += 1
        body = json.loads(r["body"])
        if r["capture_id"] is None or r["capture_id"] not in caps:
            if rv.answered([body]):
                rep.unmatched.append(f"review {r['review_id']} ({r['path'] or r['capture_id']})")
            continue
        by_cap.setdefault(r["capture_id"], []).append((r["created_at"], r["review_id"], body))

    # group captures by audio (A12): one clip per sha; the snapshot comes from the newest capture
    clips: dict[str, list[sqlite3.Row]] = {}
    for row in caps.values():
        clips.setdefault(clip_id_for(clip_sha(row)), []).append(row)

    snaps, gold, silver = [], [], []
    for clip, rows in sorted(clips.items()):
        rows.sort(key=lambda r: r["created_at"])
        # the newest capture whose snapshot is usable; a newer re-capture that failed analysis or carries
        # another stamp must not hide older labelled gold (assurance minor)
        usable = [r for r in rows if _usable(r, pinned)]
        latest = usable[-1] if usable else rows[-1]
        result = json.loads(latest["result"])
        revs = sorted((x for r in rows for x in by_cap.get(r["capture_id"], [])), key=lambda x: x[0])
        sbpm, skey = _silver_from_meta(json.loads(latest["meta"]))
        if not revs and sbpm is None and skey is None:
            continue
        if result.get("signals") is None:
            if revs:
                rep.no_signals.append(f"{clip} (capture {latest['capture_id']})")
            continue
        stamp = stamp_of(result)
        if stamp is None or sn.stamp_key(stamp) != sn.stamp_key(pinned):
            if revs:
                why = "no full estimator stamp" if stamp is None else "stamp is not the pinned one"
                rep.stale.append(f"{clip} (capture {latest['capture_id']}): {why}")
            continue
        clip_len = latest["clip_len_s"]
        if not isinstance(clip_len, int | float):
            rep.stale.append(f"{clip}: no clip length")
            continue
        dims = _merge(revs, result, clip, rep)
        signals = {k: v for k, v in result["signals"].items() if k != "estimators"}
        snaps.append(
            sn.Snapshot(
                clip_id=clip,
                set="gold",
                stamp=stamp,
                signals=signals,
                clip_len_s=float(clip_len),
                capture_id=latest["capture_id"],
                audio_sha256=clip_sha(latest),
            )
        )
        if dims:
            last = max(dims.values(), key=lambda d: (d.at, d.review_id))
            db = dims.get("downbeat_ok")
            gold.append(
                {
                    "clip_id": clip,
                    "source": last.source,
                    "bpm_true": _fmt_bpm(dims["bpm"].value) if "bpm" in dims else "",
                    "key_true": dims["key"].value if "key" in dims else "",
                    "downbeat_ok": "" if db is None else ("true" if db.value else "false"),
                    "labeled_at": _iso(last.at),
                }
            )
            green = result.get("level") == "green"
            rep.gold_greens_bpm += int(green and "bpm" in dims)
            rep.gold_greens_key += int(green and "key" in dims)
        sb = None if "bpm" in dims else sbpm
        sk = None if "key" in dims else skey
        if sb is not None or sk is not None:
            silver.append(
                {
                    "clip_id": clip,
                    "source": "samplette",
                    "bpm": "" if sb is None else _fmt_bpm(sb),
                    "key": sk or "",
                }
            )
    rep.gold_rows, rep.silver_rows, rep.snapshots = len(gold), len(silver), len(snaps)
    return snaps, gold, silver, rep


def _write_checked(out: Path, snaps: list, gold: list, silver: list) -> None:
    exported = {s.clip_id for s in snaps}
    old_snaps = sn.read_snapshots(out / "snapshots.jsonl", missing_ok=True)
    merged = sn.merge_snapshots(old_snaps, snaps)
    keep_lab = [
        r
        for r in _read_rows(out / "labels.csv", lb.LABEL_COLUMNS)
        if r["clip_id"].strip() not in exported or r["source"] == "user"
    ]
    lab_rows = sorted(keep_lab + gold, key=lambda r: (r["clip_id"], r["labeled_at"], r["source"]))
    keep_sil = [
        r for r in _read_rows(out / "silver.csv", lb.SILVER_COLUMNS) if r["clip_id"].strip() not in exported
    ]
    sil_rows = sorted(keep_sil + silver, key=lambda r: (r["clip_id"], r["source"]))

    parts = {
        "snapshots.jsonl": out / "snapshots.jsonl.part",
        "silver.csv": out / "silver.csv.part",
        "labels.csv": out / "labels.csv.part",
    }
    try:
        sn.write_snapshots(parts["snapshots.jsonl"], merged)
        parts["silver.csv"].write_text(_csv_text(lb.SILVER_COLUMNS, sil_rows), encoding="utf-8")
        parts["labels.csv"].write_text(_csv_text(lb.LABEL_COLUMNS, lab_rows), encoding="utf-8")
        # re-read with F11's strict readers before anything is replaced
        snap_ids = {s.clip_id for s in sn.read_snapshots(parts["snapshots.jsonl"]) if s.set == "gold"}
        lb.read_silver(parts["silver.csv"])
        labs = lb.read_labels(parts["labels.csv"])
        orphans = sorted(set(labs.labels) - snap_ids)
        if orphans:
            raise ExportError(f"labels without a gold snapshot: {orphans[:5]}")
        for name in ("snapshots.jsonl", "silver.csv", "labels.csv"):  # labels last: they reference snapshots
            with open(parts[name], "rb") as f:
                os.fsync(f.fileno())
            os.replace(parts[name], out / name)
    finally:
        for p in parts.values():
            p.unlink(missing_ok=True)


def run_export(
    db: Path, out: Path, *, dry_run: bool = False, pinned: dict[str, str] | None = None
) -> ExportReport:
    if not Path(db).is_file():
        raise ExportError(f"{db}: database not found")
    conn = sqlite3.connect(f"file:{Path(db).resolve()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        snaps, gold, silver, rep = collect(conn, pinned if pinned is not None else sn.pinned_stamp())
    finally:
        conn.close()
    if not dry_run:
        _write_checked(out, snaps, gold, silver)
        rep.written = True
    return rep
