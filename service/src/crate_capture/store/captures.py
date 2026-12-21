"""Capture rows: the state machine (spec §3.4), result storage and the ``capture/1`` serializer.

This module is the only writer of ``captures.state``. Every transition is a compare-and-set:
``UPDATE captures SET state=:to WHERE capture_id=:id AND state=:from``. Zero rows is a rejected transition:
logged at ERROR, recorded in ``errors`` (``/status.last_errors``) and raised as :class:`TransitionError`.
"""

from __future__ import annotations

import json
import sqlite3
import time
from datetime import UTC, datetime
from typing import Any

from ..logging import get_logger

log = get_logger("store.captures")

STATES = (
    "received",
    "analyzing",
    "analysis_failed",
    "delivering",
    "inserted",
    "inboxed",
    "dismissed",
    "insert_failed",
)
FINAL = frozenset({"inserted", "inboxed", "dismissed", "insert_failed"})
NON_FINAL = frozenset(STATES) - FINAL

ALLOWED: frozenset[tuple[str, str]] = frozenset(
    {
        ("received", "analyzing"),
        ("analyzing", "received"),  # child crash / timeout with attempts < 3, or service restart
        ("received", "analysis_failed"),  # picked with attempts == 3 (job not run)
        ("analyzing", "delivering"),  # result + insert event in one txn
        ("analysis_failed", "delivering"),  # red ANALYSIS_FAILED result + insert event in one txn
        ("delivering", "inserted"),
        ("delivering", "inboxed"),
        ("delivering", "insert_failed"),
        ("inboxed", "delivering"),  # redeliver
        ("inboxed", "dismissed"),
        ("insert_failed", "delivering"),  # redeliver
        ("inserted", "delivering"),  # redeliver(force): the user deleted the track
    }
)

_COLUMNS = frozenset(
    {
        "level",
        "needs_review",
        "audit",
        "attempts",
        "result",
        "result_ref",
        "clip_len_s",
        "last_error",
        "last_event_seq",
        "synced_at",
    }
)


class TransitionError(RuntimeError):
    def __init__(self, capture_id: str, frm: str, to: str, actual: str | None):
        self.capture_id, self.frm, self.to, self.actual = capture_id, frm, to, actual
        super().__init__(f"capture {capture_id}: transition {frm} -> {to} rejected (state is {actual})")


def iso(ts: float | None) -> str | None:
    if ts is None:
        return None
    return datetime.fromtimestamp(ts, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


COALESCED_CODES = frozenset({"ALERT_FAILED"})
"""Codes kept as ONE row with a count, so a flood (every stub capture) never hides other errors."""


def record_error(
    conn: sqlite3.Connection, code: str, message: str, capture_id: str | None = None, now: float | None = None
) -> None:
    """Append to ``errors`` (``/status.last_errors``). Kept to the newest 1000 rows. Codes in
    :data:`COALESCED_CODES` keep one row: ``count`` + 1, ``at`` = last seen, ``first_at`` = first seen."""
    now = now if now is not None else time.time()
    count, first = 1, now
    if code in COALESCED_CODES:
        old = conn.execute(
            "SELECT id, count, coalesce(first_at, at) FROM errors WHERE code=? ORDER BY id DESC LIMIT 1",
            (code,),
        ).fetchone()
        if old is not None:
            count, first = old[1] + 1, old[2]
            conn.execute("DELETE FROM errors WHERE code=?", (code,))
    conn.execute(
        "INSERT INTO errors(at, code, message, capture_id, count, first_at) VALUES (?, ?, ?, ?, ?, ?)",
        (now, code, message[:500], capture_id, count, first),
    )
    conn.execute("DELETE FROM errors WHERE id <= (SELECT max(id) - 1000 FROM errors)")


def ingest_reasons(meta: dict) -> list[str]:
    """System reasons decided at ingest from ``capture-meta`` alone (ruling A8). Stored in
    ``captures.ingest_reasons``; every pipeline passes them to the scorer. ``SILENT_CAPTURE``: the region's
    peak is exactly 0 (S3: never analysed). ``CAPTURE_NO_INPUT`` (F3b): the extension's input meter says the
    capture input had no channels, or the buffer is silent and no sound at all arrived since arming (a capture
    fault, not quiet music)."""
    out = []
    health = meta.get("capture_health") or {}
    if health.get("peak") == 0:
        out.append("SILENT_CAPTURE")
    inp = health.get("input") or {}
    never_heard = health.get("peak") == 0 and inp.get("no_input") and inp.get("sound_s") == 0
    if inp.get("reason") == "EMPTY_INPUT" or never_heard:
        out.append("CAPTURE_NO_INPUT")
    return out


def get_state(conn: sqlite3.Connection, capture_id: str) -> str | None:
    row = conn.execute("SELECT state FROM captures WHERE capture_id=?", (capture_id,)).fetchone()
    return row[0] if row else None


def transition(
    conn: sqlite3.Connection, capture_id: str, frm: str, to: str, *, now: float | None = None, **cols: Any
) -> None:
    """CAS ``frm -> to`` and set ``cols`` in the same statement. Raises :class:`TransitionError`."""
    now = now if now is not None else time.time()
    bad = set(cols) - _COLUMNS
    if bad:
        raise ValueError(f"not settable in a transition: {sorted(bad)}")
    if (frm, to) not in ALLOWED:
        actual = get_state(conn, capture_id)
        _reject(conn, capture_id, frm, to, actual, now, "edge not allowed")
    sets = ["state=?", "updated_at=?"] + [f"{c}=?" for c in cols]
    args: list[Any] = [to, now, *(_encode(c, v) for c, v in cols.items()), capture_id, frm]
    cur = conn.execute(f"UPDATE captures SET {', '.join(sets)} WHERE capture_id=? AND state=?", args)
    if cur.rowcount != 1:
        _reject(conn, capture_id, frm, to, get_state(conn, capture_id), now, "state changed")
    log.info("capture state", extra={"capture_id": capture_id, "from": frm, "to": to})


def _reject(conn, capture_id, frm, to, actual, now, why) -> None:  # noqa: ANN001
    err = TransitionError(capture_id, frm, to, actual)
    log.error(
        "rejected transition: %s",
        why,
        extra={"capture_id": capture_id, "from": frm, "to": to, "actual": actual},
    )
    # Store.tx() records it in /status.last_errors after the caller's transaction rolls back.
    raise err


def _encode(col: str, value: Any) -> Any:
    if col in ("result", "last_error") and value is not None and not isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if col in ("needs_review", "audit"):
        return int(bool(value))
    return value


def update(conn: sqlite3.Connection, capture_id: str, *, now: float | None = None, **cols: Any) -> None:
    """Set non-state columns (no state change). ``result``/``level`` go through a transition."""
    if "state" in cols or "result" in cols or "level" in cols:
        raise ValueError("use transition() for state and set_result() for result/level")
    bad = set(cols) - _COLUMNS
    if bad:
        raise ValueError(f"unknown columns: {sorted(bad)}")
    sets = ["updated_at=?"] + [f"{c}=?" for c in cols]
    conn.execute(
        f"UPDATE captures SET {', '.join(sets)} WHERE capture_id=?",
        [now if now is not None else time.time(), *(_encode(c, v) for c, v in cols.items()), capture_id],
    )


def result_columns(result: dict) -> dict[str, Any]:
    """The columns derived from a ``result/1``: the row's level is always the blob's level (S04)."""
    level = result.get("level")
    if level not in ("green", "yellow", "red"):
        raise ValueError(f"result without a valid level: {level!r}")
    for dim in ("bpm", "key", "downbeat", "system"):
        if (result.get(dim) or {}).get("level") not in ("green", "yellow", "red"):
            raise ValueError(f"result.{dim} without a valid level")
    return {
        "result": result,
        "level": level,
        "needs_review": level != "green",
        "audit": bool(result.get("audit")),
    }


def insert_received(
    conn: sqlite3.Connection, *, capture_id: str, sha256: str, dir: str, meta: dict, now: float
) -> None:
    conn.execute(
        "INSERT INTO captures(capture_id, state, sha256, dir, meta, ingest_reasons, created_at, updated_at)"
        " VALUES (?, 'received', ?, ?, ?, ?, ?, ?)",
        (
            capture_id,
            sha256,
            dir,
            json.dumps(meta, ensure_ascii=False),
            json.dumps(ingest_reasons(meta)),
            now,
            now,
        ),
    )


def get_row(conn: sqlite3.Connection, capture_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM captures WHERE capture_id=?", (capture_id,)).fetchone()


def serialize(row: sqlite3.Row) -> dict[str, Any]:
    """``capture/1``. ``level`` is present iff ``result`` is, and is copied from ``result.level``."""
    out: dict[str, Any] = {
        "capture_id": row["capture_id"],
        "state": row["state"],
        "needs_review": bool(row["needs_review"]),
        "audit": bool(row["audit"]),
        "attempts": row["attempts"],
        "created_at": iso(row["created_at"]),
        "updated_at": iso(row["updated_at"]),
        "last_error": json.loads(row["last_error"]) if row["last_error"] else None,
        "synced_at": iso(row["synced_at"]),
    }
    if row["result"]:
        result = json.loads(row["result"])
        if row["level"] != result.get("level"):
            # Never happens through set_result; if it does, the blob wins and we say so loudly.
            log.error(
                "capture.level != result.level",
                extra={"capture_id": row["capture_id"], "row": row["level"], "blob": result.get("level")},
            )
        out["result"] = result
        out["level"] = result.get("level")
    return out
