"""Reviews (F17): where human truth enters the system (R1).

``review/1`` bodies come from the device (Needs review, Audit, Apply) and the ``/label`` page. This module
holds the rules; ``api/reviews.py`` is the HTTP shell; ``golden/export.py`` turns reviews into gold rows.

Rules (``.team/features/F17/plan.md``, decisions D1-D8):

- A review never changes the stored result, level or state (T02). It only clears ``needs_review`` / ``audit``.
- Every stored body keeps ``_shown``: the values the user judged. ``double`` means 2 x ``bpm.value`` as shown
  (A5), never ``warp_bpm``; export resolves against ``_shown`` even after a re-analysis (T28).
- A body that contradicts what was shown (``wrong`` + the shown value, ``double`` + a value that is not 2x)
  is refused (``REVIEW_INCONSISTENT``): a fat-fingered label must never reach gold.
- Flags only clear, never re-set; a skip never clears (A1, T01, T26).
- A wrong verdict on a capture shown green, from any source, is a wrong-green (``AUDIT_WRONG_GREEN``).
"""

from __future__ import annotations

import json
import math
import posixpath
import sqlite3
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from . import contracts
from .scoring.keys import Key, parse_key

TOL = 0.02
"""Relative BPM tolerance: the gate's "correct" (charter, F11 A3). Used for consistency checks."""
BPM_RANGE = (20.0, 400.0)
MAX_BODY_BYTES = 64 * 1024
DIMS = ("bpm", "key", "downbeat", "system")
FIELDS = (
    "review_id",
    "capture_id",
    "path",
    "source",
    "bpm_verdict",
    "true_bpm",
    "key_verdict",
    "true_key",
    "downbeat_ok",
    "atonal",
)
WRONG_BPM = frozenset({"wrong", "double", "half"})
WRONG_KEY = frozenset({"wrong", "relative"})
GOLD_SOURCE = {"needs_review": "review", "audit": "audit", "label_page": "label_page", "apply": "apply"}
"""review/1 ``source`` -> labels.csv ``source`` (F11 A15)."""
WRONG_GREEN_CODE = "AUDIT_WRONG_GREEN"
NO_KEY = "none"


class ReviewError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


# ------------------------------------------------------------------------------------------- parsing


def _no_constants(name: str) -> Any:
    raise ValueError(f"{name} is not a number")


def parse_json(raw: bytes) -> Any:
    """JSON without NaN / Infinity (Python's json accepts them by default)."""
    if len(raw) > MAX_BODY_BYTES:
        raise ReviewError(413, "TOO_LARGE", f"review body over {MAX_BODY_BYTES} bytes")
    try:
        return json.loads(raw, parse_constant=_no_constants)
    except (ValueError, UnicodeDecodeError) as e:
        raise ReviewError(400, "BAD_REQUEST", f"body is not JSON: {e}") from e


def normalise(body: Any) -> dict[str, Any]:
    """Validate ``review/1`` plus the rules the schema cannot say; return the known fields only."""
    if not isinstance(body, dict):
        raise ReviewError(400, "INVALID_REVIEW", "review must be a JSON object")
    problems = contracts.errors("review", body)
    if problems:
        raise ReviewError(400, "INVALID_REVIEW", "review/1 invalid: " + "; ".join(problems)[:400])
    out = {k: body[k] for k in FIELDS if k in body}
    out.setdefault("capture_id", None)
    out.setdefault("path", None)
    tb = out.get("true_bpm")
    if tb is not None:
        if isinstance(tb, bool) or not isinstance(tb, int | float) or not math.isfinite(tb):
            raise ReviewError(400, "INVALID_REVIEW", "true_bpm must be a finite number")
        if not BPM_RANGE[0] <= tb <= BPM_RANGE[1]:
            raise ReviewError(400, "INVALID_REVIEW", f"true_bpm {tb} outside {BPM_RANGE}")
        out["true_bpm"] = float(tb)
    if "atonal" in out and not isinstance(out["atonal"], bool):
        raise ReviewError(400, "INVALID_REVIEW", "atonal must be a boolean")
    if out.get("atonal") is False:
        del out["atonal"]
    if out["bpm_verdict"] == "skip" and tb is not None:
        raise ReviewError(400, "INVALID_REVIEW", "bpm_verdict skip with a true_bpm")
    if out["key_verdict"] == "skip" and ("true_key" in out or out.get("atonal")):
        raise ReviewError(400, "INVALID_REVIEW", "key_verdict skip with a key answer")
    if out.get("atonal") and (out["key_verdict"] != "wrong" or "true_key" in out):
        raise ReviewError(400, "INVALID_REVIEW", "atonal needs key_verdict wrong and no true_key")
    path = out.get("path")
    if path is not None and ".." in path.split("/"):
        raise ReviewError(400, "INVALID_REVIEW", "path must not contain '..'")
    if path is not None and posixpath.normpath(path) != path.rstrip("/") and path != "/":
        raise ReviewError(400, "INVALID_REVIEW", "path must be normalised")
    return out


def content_key(body: Mapping[str, Any]) -> str:
    """The answer without its id: a device retry with a fresh ``review_id`` is the same answer (S2)."""
    return json.dumps(
        {k: body[k] for k in FIELDS if k in body and k != "review_id"}, sort_keys=True, separators=(",", ":")
    )


def canonical(body: Mapping[str, Any]) -> str:
    return json.dumps({k: body[k] for k in FIELDS if k in body}, sort_keys=True, separators=(",", ":"))


# ------------------------------------------------------------------------------------- shown values


def anchor_s(result: Mapping[str, Any]) -> float | None:
    """Where the analysis put beat 1: ``signals.downbeat.anchor_s``, else the first beat, else the first
    warp marker (T14: the click must start at the analysed downbeat so a wrong one is audible)."""
    sig = result.get("signals") or {}
    db = sig.get("downbeat") or {}
    if isinstance(db.get("anchor_s"), int | float):
        return float(db["anchor_s"])
    beats = sig.get("beats_clip_s") or []
    if beats and isinstance(beats[0], int | float):
        return float(beats[0])
    markers = (result.get("warp") or {}).get("markers") or []
    if markers and isinstance(markers[0].get("sample_time"), int | float):
        return float(markers[0]["sample_time"])
    return None


def shown(result: Mapping[str, Any], result_ref: str | None = None) -> dict[str, Any]:
    """The part of a result the user judged; stored with the review."""
    bpm, key = result.get("bpm") or {}, result.get("key") or {}
    return {
        "level": result.get("level"),
        "levels": {d: (result.get(d) or {}).get("level") for d in DIMS},
        "bpm": bpm.get("value"),
        "warp_bpm": bpm.get("warp_bpm"),
        "bpm_candidates": list(bpm.get("candidates") or []),
        "key": key.get("value"),
        "key_candidates": list(key.get("candidates") or []),
        "anchor_s": anchor_s(result),
        "analyzer_version": result.get("analyzer_version"),
        "result_ref": result_ref,
    }


def _close(a: float, b: float) -> bool:
    return b > 0 and abs(a / b - 1) <= TOL


def _key(name: Any) -> Key | None:
    return parse_key(name) if isinstance(name, str) else None


def check_consistent(body: Mapping[str, Any], sh: Mapping[str, Any]) -> None:
    """Refuse answers that contradict the shown values (``REVIEW_INCONSISTENT``)."""
    v, tb, bv = sh.get("bpm"), body.get("true_bpm"), body["bpm_verdict"]
    if bv in ("correct", "double", "half") and not isinstance(v, int | float):
        raise ReviewError(400, "REVIEW_INCONSISTENT", f"bpm_verdict {bv}: no BPM was shown")
    if tb is not None and isinstance(v, int | float) and v > 0:
        expect = {"correct": v, "double": 2 * v, "half": v / 2}.get(bv)
        if expect is not None and not _close(tb, expect):
            raise ReviewError(
                400, "REVIEW_INCONSISTENT", f"bpm_verdict {bv} means {expect:g}, true_bpm is {tb:g}"
            )
        if bv == "wrong" and _close(tb, v):
            raise ReviewError(
                400, "REVIEW_INCONSISTENT", f"true_bpm {tb:g} is the shown value {v:g}: that is correct"
            )
    k, tk, kv = _key(sh.get("key")), _key(body.get("true_key")), body["key_verdict"]
    if kv in ("correct", "relative") and k is None:
        raise ReviewError(400, "REVIEW_INCONSISTENT", f"key_verdict {kv}: no key was shown")
    if tk is not None and k is not None:
        expect_k = {"correct": k, "relative": k.relative()}.get(kv)
        if expect_k is not None and tk != expect_k:
            raise ReviewError(
                400, "REVIEW_INCONSISTENT", f"key_verdict {kv} means {expect_k.name}, true_key is {tk.name}"
            )
        if kv == "wrong" and tk == k:
            raise ReviewError(400, "REVIEW_INCONSISTENT", f"true_key {tk.name} is the shown key")


# --------------------------------------------------------------------------------- flags, wrong-green


def effective(body: Mapping[str, Any]) -> dict[str, Any]:
    """What a review actually answers. A bare Apply is not a label (F14 A3, F17 A3): for ``source=apply`` a
    dimension counts only when the user changed it in Live (bpm wrong/double/half, key wrong/relative/atonal).
    ``correct`` (with or without the shown value attached) and ``downbeat_ok`` are dropped: check_consistent
    already forces ``correct`` + a value to be the shown value, and Apply has no downbeat choice."""
    b = dict(body)
    if b.get("source") != "apply":
        return b
    if b.get("bpm_verdict") not in WRONG_BPM:
        b["bpm_verdict"] = "skip"
        b.pop("true_bpm", None)
    if b.get("key_verdict") not in WRONG_KEY:
        b["key_verdict"] = "skip"
        b.pop("true_key", None)
        b.pop("atonal", None)
    b.pop("downbeat_ok", None)
    return b


def answered(bodies: Iterable[Mapping[str, Any]]) -> set[str]:
    out: set[str] = set()
    for b in map(effective, bodies):
        if b.get("bpm_verdict", "skip") != "skip":
            out.add("bpm")
        if b.get("key_verdict", "skip") != "skip":
            out.add("key")
        if isinstance(b.get("downbeat_ok"), bool):
            out.add("downbeat")
    return out


def clears(sh: Mapping[str, Any], done: set[str]) -> tuple[bool, bool]:
    """``(needs_review_cleared, audit_cleared)`` for the answered dimensions ``done`` (A1, D4).

    A non-green downbeat needs a ``downbeat_ok`` answer only when there was a grid to judge (an anchor)."""
    levels = sh.get("levels") or {}
    need = set()
    for d in ("bpm", "key", "downbeat"):
        if levels.get(d) != "green" and not (d == "downbeat" and sh.get("anchor_s") is None):
            need.add(d)
    if levels.get("system") != "green":
        need |= {"bpm", "key"}  # no verdict field for system: the user labelled the clip itself
    return need <= done, {"bpm", "key"} <= done


def is_wrong_green(body: Mapping[str, Any], sh: Mapping[str, Any] | None) -> bool:
    if not sh or sh.get("level") != "green":
        return False
    body = effective(body)
    return (
        body.get("bpm_verdict") in WRONG_BPM
        or body.get("key_verdict") in WRONG_KEY
        or bool(body.get("atonal"))
        or body.get("downbeat_ok") is False
    )


def audit_stats(conn: sqlite3.Connection) -> dict[str, int]:
    """``/status.audit``: per capture, never per row. ``n`` = captures with a non-skip audit answer;
    ``wrong_green`` = captures shown green that any human review called wrong (D5)."""
    audited: set[str] = set()
    wrong: set[str] = set()
    for cid, source, raw, level in conn.execute(
        "SELECT r.capture_id, r.source, r.body, c.level FROM reviews r"
        " LEFT JOIN captures c ON c.capture_id = r.capture_id WHERE r.capture_id IS NOT NULL"
    ):
        try:
            b = json.loads(raw)
        except ValueError:
            continue
        if source == "audit" and answered([b]):
            audited.add(cid)
        if is_wrong_green(b, b.get("_shown") or {"level": level}):  # no _shown: rows not written by F17
            wrong.add(cid)
    return {"n": len(audited), "wrong_green": len(wrong)}


# ------------------------------------------------------------------------------------- resolution


class _Unresolved:
    def __repr__(self) -> str:
        return "UNRESOLVED"


UNRESOLVED: Any = _Unresolved()


@dataclass(frozen=True)
class Resolved:
    """Absolute values from one review (A14). ``None`` = not answered; ``UNRESOLVED`` = answered ``wrong``
    without a value (no gold row for that dimension)."""

    bpm: Any = None
    key: Any = None  # canonical key name, NO_KEY, None or UNRESOLVED
    downbeat_ok: bool | None = None


def resolve(body: Mapping[str, Any], sh: Mapping[str, Any] | None) -> Resolved:
    """Turn verdicts into absolute values against what was shown. Apply bodies are reduced by
    :func:`effective` first, so a bare Apply resolves to nothing (F14 A3)."""
    sh = sh or {}
    body = effective(body)
    bpm: Any = None
    bv, tb, v = body.get("bpm_verdict", "skip"), body.get("true_bpm"), sh.get("bpm")
    if bv != "skip":
        if tb is not None:
            bpm = round(float(tb), 3)
        elif isinstance(v, int | float) and v > 0 and bv in ("correct", "double", "half"):
            bpm = round(float(v) * {"correct": 1.0, "double": 2.0, "half": 0.5}[bv], 3)
            if not BPM_RANGE[0] <= bpm <= BPM_RANGE[1]:
                bpm = UNRESOLVED
        else:
            bpm = UNRESOLVED
    key: Any = None
    kv, k = body.get("key_verdict", "skip"), _key(sh.get("key"))
    if kv != "skip":
        tk = _key(body.get("true_key"))
        if body.get("atonal"):
            key = NO_KEY
        elif tk is not None:
            key = tk.name
        elif k is not None and kv == "correct":
            key = k.name
        elif k is not None and kv == "relative":
            key = k.relative().name
        else:
            key = UNRESOLVED
    db = body.get("downbeat_ok")
    return Resolved(bpm, key, db if isinstance(db, bool) else None)


# ------------------------------------------------------------------------------------------ queue

GROUP_NEEDS_REVIEW, GROUP_AUDIT, GROUP_UNLABELLED = 0, 1, 2
GROUP_NAMES = ("needs_review", "audit", "unlabelled")


def queue_key(row: Mapping[str, Any], labelled: bool) -> tuple | None:
    """Sort key of a capture in the label queue, or None when it is not queued (A6, T61).

    Group 0: needs review (insert_failed first, red before yellow, oldest first). Group 1: audits, oldest
    first. Group 2: unlabelled captures with a result, newest first. The capture id breaks ties."""
    if not row["has_result"]:
        return None
    cid = row["capture_id"]
    if row["needs_review"] and row["level"] in ("red", "yellow"):
        return (
            GROUP_NEEDS_REVIEW,
            0 if row["state"] == "insert_failed" else 1,
            0 if row["level"] == "red" else 1,
            row["created_at"],
            cid,
        )
    if row["audit"]:
        return (GROUP_AUDIT, 0, 0, row["created_at"], cid)
    if not labelled:
        return (GROUP_UNLABELLED, 0, 0, -row["created_at"], cid)
    return None
