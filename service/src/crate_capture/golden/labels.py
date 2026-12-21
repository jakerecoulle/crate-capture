"""``labels.csv`` (gold), ``silver.csv`` and ``baseline.json``: strict readers (bad input = exit 2).

labels.csv columns: ``clip_id,source,bpm_true,key_true,downbeat_ok,labeled_at``
  - ``source``: user | audit | review | label_page | apply (gold, ruling A15). Anything else is an error.
  - ``bpm_true``: empty, or a plain decimal in [20, 400] (``87,0`` and ``87 BPM`` are rejected).
  - ``key_true``: empty, ``none`` (atonal, ruling A6) or a key with an explicit mode (``F# minor``, ``Bbm``,
    ``D min``). Enharmonics are equal (``C# minor`` == ``Db minor``). Two keys or a mode-less key is rejected.
  - ``downbeat_ok``: empty, ``true`` or ``false`` (ruling A7: a wrong downbeat on a green clip
    is wrong-green).
  - ``labeled_at``: ISO 8601 timestamp, required. Several rows for a clip: identical rows collapse;
    conflicting
    rows -> the latest ``labeled_at`` wins and a warning is reported.
  Labels are absolute values; F17's export resolves verdicts (``double``, ``relative``) before writing (A14).

silver.csv columns: ``clip_id,source,bpm,key`` with source samplette | discogs. Reported, never gated.
"""

from __future__ import annotations

import csv
import hashlib
import json
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from crate_capture.scoring.keys import Key, parse_key

GOLD_SOURCES = ("user", "audit", "review", "label_page", "apply")
SILVER_SOURCES = ("samplette", "discogs")
LABEL_COLUMNS = ("clip_id", "source", "bpm_true", "key_true", "downbeat_ok", "labeled_at")
SILVER_COLUMNS = ("clip_id", "source", "bpm", "key")
BPM_RANGE = (20.0, 400.0)
NO_KEY = "none"
_DECIMAL = re.compile(r"^\d+(\.\d+)?$")
_ISO = re.compile(r"^\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$")


class LabelError(ValueError):
    """A labels/silver/baseline file is malformed (exit 2, naming the row)."""


@dataclass(frozen=True)
class Label:
    clip_id: str
    source: str
    bpm: float | None
    key: Key | str | None  # Key, NO_KEY ("none") or None (unlabelled)
    downbeat_ok: bool | None
    labeled_at: str

    @property
    def empty(self) -> bool:
        return self.bpm is None and self.key is None and self.downbeat_ok is None

    def values(self) -> tuple:
        k = self.key.name if isinstance(self.key, Key) else self.key
        return (self.bpm, k, self.downbeat_ok)


def parse_bpm(text: str, where: str) -> float | None:
    t = text.strip()
    if not t:
        return None
    if not _DECIMAL.match(t):
        raise LabelError(f"{where}: bpm {text!r} is not a plain decimal")
    v = float(t)
    if not (math.isfinite(v) and BPM_RANGE[0] <= v <= BPM_RANGE[1]):
        raise LabelError(f"{where}: bpm {v} outside {BPM_RANGE}")
    return v


def parse_key_label(text: str, where: str) -> Key | str | None:
    t = text.strip()
    if not t:
        return None
    if t.lower() == NO_KEY:
        return NO_KEY
    m = re.match(r"^\s*[A-Ga-g]\s*[#♯b♭]?\s*(.*)$", t)
    if not m or not m.group(1):  # a mode is required: a bare "D" could mean either
        raise LabelError(f"{where}: key {text!r} needs an explicit mode (e.g. 'D minor')")
    k = parse_key(t)
    if k is None:
        raise LabelError(f"{where}: key {text!r} is not a major/minor key")
    return k


def _parse_bool(text: str, where: str) -> bool | None:
    t = text.strip().lower()
    if t == "":
        return None
    if t in ("true", "false"):
        return t == "true"
    raise LabelError(f"{where}: downbeat_ok must be true, false or empty, got {text!r}")


def _rows(path: Path, columns: tuple[str, ...]) -> list[tuple[int, dict[str, str]]]:
    try:
        text = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        raise LabelError(f"{path}: {exc}") from exc
    reader = csv.DictReader(text.splitlines())
    if tuple(reader.fieldnames or ()) != columns:
        raise LabelError(f"{path.name}: header must be {','.join(columns)}, got {reader.fieldnames}")
    out = []
    for i, row in enumerate(reader, 2):
        if None in row or any(v is None for v in row.values()):
            raise LabelError(f"{path.name}:{i}: wrong number of fields")
        if all(not v.strip() for v in row.values()):
            continue
        if row["clip_id"] == columns[0]:
            raise LabelError(f"{path.name}:{i}: repeated header")
        out.append((i, row))
    return out


def _parses(at: str) -> bool:
    try:
        _utc(at)
    except ValueError:
        return False
    return True


def _utc(at: str) -> str:
    """Sort key: the timestamp in UTC (mixed offsets order correctly). A date alone is midnight UTC."""
    from datetime import UTC, datetime

    d = datetime.fromisoformat(at.replace(" ", "T"))
    if d.tzinfo is None:
        d = d.replace(tzinfo=UTC)
    return d.astimezone(UTC).isoformat()


@dataclass
class LabelSet:
    labels: dict[str, Label]
    warnings: list[str]
    rows: int


def read_labels(path: str | Path) -> LabelSet:
    p = Path(path)
    if not p.is_file():
        raise LabelError(f"{p}: not found (an empty corpus is a header-only file)")
    by_clip: dict[str, list[Label]] = {}
    rows = _rows(p, LABEL_COLUMNS)
    for i, r in rows:
        where = f"{p.name}:{i}"
        cid = r["clip_id"].strip()
        if not cid:
            raise LabelError(f"{where}: clip_id empty")
        src = r["source"]
        if src not in GOLD_SOURCES:
            raise LabelError(f"{where}: source {src!r} is not gold {GOLD_SOURCES}")
        at = r["labeled_at"].strip()
        if not _ISO.match(at) or not _parses(at):
            raise LabelError(f"{where}: labeled_at {at!r} is not ISO 8601")
        lab = Label(
            cid,
            src,
            parse_bpm(r["bpm_true"], where),
            parse_key_label(r["key_true"], where),
            _parse_bool(r["downbeat_ok"], where),
            at,
        )
        if lab.empty:
            raise LabelError(f"{where}: no label value (skips are not exported)")
        by_clip.setdefault(cid, []).append(lab)
    labels: dict[str, Label] = {}
    warnings: list[str] = []
    for cid, labs in sorted(by_clip.items()):
        labs.sort(key=lambda lab: (_utc(lab.labeled_at), lab.source))
        if len({lab.values() for lab in labs}) > 1:
            warnings.append(f"conflicting labels for {cid}: latest ({labs[-1].labeled_at}) wins")
        labels[cid] = labs[-1]
    return LabelSet(labels, warnings, len(rows))


@dataclass(frozen=True)
class SilverLabel:
    clip_id: str
    source: str
    bpm: float | None
    key: Key | None


def read_silver(path: str | Path) -> dict[str, SilverLabel]:
    p = Path(path)
    if not p.is_file():
        return {}
    out: dict[str, SilverLabel] = {}
    for i, r in _rows(p, SILVER_COLUMNS):
        where = f"{p.name}:{i}"
        if r["source"] not in SILVER_SOURCES:
            raise LabelError(f"{where}: silver source {r['source']!r} not in {SILVER_SOURCES}")
        k = parse_key_label(r["key"], where)
        out[r["clip_id"].strip()] = SilverLabel(
            r["clip_id"].strip(), r["source"], parse_bpm(r["bpm"], where), k if isinstance(k, Key) else None
        )
    return out


# ------------------------------------------------------------------------------------------ baseline

BASELINE_SCHEMA = "baseline/1"


def canonical(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def baseline_sha(body: dict[str, Any]) -> str:
    return hashlib.sha256(canonical({k: v for k, v in body.items() if k != "sha256"}).encode()).hexdigest()


def read_baseline(path: str | Path) -> dict[str, Any]:
    """Missing, invalid or hand-edited (sha mismatch, ruling A10) is an error: never an empty baseline."""
    p = Path(path)
    try:
        body = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise LabelError(f"{p}: {exc}") from exc
    if not isinstance(body, dict) or body.get("schema") != BASELINE_SCHEMA:
        raise LabelError(f"{p.name}: not a {BASELINE_SCHEMA} file")
    for k, typ in (
        ("stamp", dict),
        ("clips", dict),
        ("wrong_green", list),
        ("accuracy", dict),
        ("changes", list),
    ):
        if not isinstance(body.get(k), typ):
            raise LabelError(f"{p.name}: {k} missing or not a {typ.__name__}")
    if body.get("sha256") != baseline_sha(body):
        raise LabelError(
            f"{p.name}: sha256 does not match its contents (hand-edited?); run crate-golden accept"
        )
    # S1: a recomputed sha is not enough. Every accepted wrong-green must trace to an `accept
    # --force-with-reason` entry in the change log, so editing wrong_green (and re-hashing) cannot hide one.
    forgiven: set[str] = set()
    for ch in body["changes"]:
        if not isinstance(ch, dict) or not str(ch.get("reason", "")).strip():
            raise LabelError(f"{p.name}: a changes entry has no reason")
        forgiven.update(ch.get("added_wrong_green") or [])
    untraced = sorted(set(body["wrong_green"]) - forgiven)
    if untraced:
        raise LabelError(f"{p.name}: wrong_green {untraced[:5]} have no accept --force-with-reason entry")
    return body


def write_baseline(path: str | Path, body: dict[str, Any]) -> str:
    body = {**body, "schema": BASELINE_SCHEMA}
    body["sha256"] = baseline_sha(body)
    p = Path(path)
    tmp = p.with_name(p.name + ".part")
    tmp.write_text(json.dumps(body, sort_keys=True, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(p)
    return body["sha256"]


# ------------------------------------------------------------------------------- committed corpus sha

CORPUS_FILES = ("snapshots.jsonl", "labels.csv", "silver.csv", "baseline.json")
CORPUS_SHA_FILE = "BASELINE.sha256"


def corpus_sha(d: str | Path) -> str:
    """sha256 over the golden corpus content (file names + bytes, CRLF normalised). A missing file hashes as
    absent, so deleting one changes the sha too."""
    h = hashlib.sha256()
    for name in CORPUS_FILES:
        f = Path(d) / name
        h.update(name.encode() + b"\0")
        h.update(f.read_bytes().replace(b"\r\n", b"\n") if f.is_file() else b"<absent>")
        h.update(b"\0")
    return h.hexdigest()


def check_corpus_sha(d: str | Path) -> None:
    """Committed-value check (leader ruling on S1): ``BASELINE.sha256`` must equal the recomputed corpus sha.

    Only ``crate-golden accept`` rewrites it, and ci-ok flags every PR that touches it for leader sign-off, so
    removing a clip, relabelling or re-hashing baseline.json by hand cannot pass silently."""
    p = Path(d) / CORPUS_SHA_FILE
    try:
        committed = p.read_text(encoding="utf-8").split()[0]
    except (OSError, IndexError) as exc:
        raise LabelError(f"BASELINE_MISMATCH: {p} missing or empty ({exc})") from exc
    now = corpus_sha(d)
    if committed != now:
        raise LabelError(
            f"BASELINE_MISMATCH: corpus sha {now[:16]} != committed {CORPUS_SHA_FILE} {committed[:16]}; "
            "the corpus changed without crate-golden accept"
        )


COUNT_KEYS = ("gold_labelled", "gold_bpm_labelled", "gold_key_labelled", "gold_greens_bpm", "gold_greens_key")
LABEL_COUNT_KEYS = COUNT_KEYS[:3]
GREEN_COUNT_KEYS = COUNT_KEYS[3:]


def format_baseline_file(sha: str, counts: dict[str, int]) -> str:
    """``BASELINE.sha256``: the corpus sha, then ``key=value`` evidence counts (compared with the base)."""
    return sha + "\n" + "".join(f"{k}={int(counts.get(k, 0))}\n" for k in COUNT_KEYS)


def parse_baseline_file(text: str | None) -> tuple[str | None, dict[str, int]]:
    """``(sha, counts)``; ``(None, zeros)`` for a base branch that has no file yet."""
    counts = dict.fromkeys(COUNT_KEYS, 0)
    if not text or not text.strip():
        return None, counts
    lines = text.split("\n")
    for line in lines[1:]:
        if "=" in line:
            k, v = line.split("=", 1)
            if k.strip() in counts:
                try:
                    counts[k.strip()] = int(v)
                except ValueError as exc:
                    raise LabelError(f"{CORPUS_SHA_FILE}: bad count {line!r}") from exc
    return lines[0].split()[0], counts


def write_corpus_sha(d: str | Path, counts: dict[str, int] | None = None) -> str:
    sha = corpus_sha(d)
    (Path(d) / CORPUS_SHA_FILE).write_text(format_baseline_file(sha, counts or {}), encoding="utf-8")
    return sha
