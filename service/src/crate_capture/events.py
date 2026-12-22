"""Event log, cursor, lease, stale/offline and acks (spec §3.3, rulings A4, A5, A7).

All functions take an open connection inside the caller's transaction (``Store.tx()``), so a result and its
event are always written together. :class:`EventHub` wakes parked long-polls after a commit.

Cursor (ruling A4): ``cursors.seq`` = every event at or below it is done. It covers every type. It is
``min(first unacked capture.insert - 1, delivered_seq)``, never decreasing, where ``delivered_seq`` is the
highest seq ever returned to the lease holder. An unacked insert is returned to the holder on every poll
whatever ``after`` says (the hint can only skip ``review.changed``), so no insert is ever lost.

Lease (sticky): the first instance polling as ``role=inserter`` holds it until it releases it
(``POST /v1/lease/release``) or does not renew it for ``lease_timeout_s`` (TTL, 20 s); any other inserter
poll meanwhile gets ``observer`` (409 on ack). Latest-wins made two Live instances insert one capture twice
(F8 bench 8b). A parked long-poll renews every ``lease_renew_s`` (F6b), so TTL < poll timeout is safe.

In-flight binding (F6b review B1): a delivered insert is bound to the instance it went to (``delivered_to``)
until acked or ``inflight_timeout_s`` after delivery. The holder only gets inserts before the first one bound
to another instance (order kept). After the timeout, or after that instance released the lease, the insert
goes to the new holder with ``redelivery: true`` so the device checks for an existing track first. The bound
instance may still ack it even if it lost the lease meanwhile.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .config import Config
from .logging import get_logger
from .scoring.rules import system_level
from .store import captures as cap
from .store.captures import iso

log = get_logger("events")

INSERT = "capture.insert"
REVIEW_CHANGED = "review.changed"
RED = 0xFF3636


class EventError(Exception):
    def __init__(self, status: int, code: str, message: str, retryable: bool = False):
        super().__init__(message)
        self.status, self.code, self.message, self.retryable = status, code, message, retryable


class EventHub:
    """Wakes parked long-polls. ``notify()`` may be called from any thread, after the commit."""

    def __init__(self) -> None:
        self._loop: asyncio.AbstractEventLoop | None = None
        self._event: asyncio.Event | None = None
        self._lock = threading.Lock()

    def bind(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop
        self._event = asyncio.Event()

    def current(self) -> asyncio.Event:
        """Take this BEFORE querying; a notify between the query and the wait still sets it."""
        assert self._event is not None, "EventHub not bound to a loop"
        return self._event

    def _fire(self) -> None:
        ev, self._event = self._event, asyncio.Event()
        if ev is not None:
            ev.set()

    def notify(self) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            self._fire()
        else:
            loop.call_soon_threadsafe(self._fire)


# --- appending -------------------------------------------------------------------------------------------


def insert_payload(result: dict, *, clip_path: str, clip_len_s: float, result_ref: str) -> dict:
    reasons: list[str] = []
    for dim in ("system", "bpm", "key", "downbeat"):
        if dim == "key" and (result.get("key") or {}).get("enabled") is False:
            continue  # M1: features.key off -> key reasons never reach the device
        for r in (result.get(dim) or {}).get("reasons", []):
            if r not in reasons:
                reasons.append(r)
    display = result["display"]
    return {
        "clip_path": clip_path,
        "clip_len_s": round(float(clip_len_s), 6),
        "track_name": display["track_name"],
        "clip_name": display["clip_name"],
        "level": result["level"],
        "color_rgb": display["color_rgb"],
        "calibrating": bool(result.get("calibrating")),
        "audit": bool(result.get("audit")),
        "reasons": reasons,
        "warp": result["warp"],
        "result_ref": result_ref,
    }


def _cursor_row(conn: sqlite3.Connection) -> sqlite3.Row:
    return conn.execute("SELECT * FROM cursors WHERE role='inserter'").fetchone()


def append_insert(
    conn: sqlite3.Connection, cfg: Config, capture_id: str, payload: dict, now: float, *, fresh: bool = False
) -> int:
    """Append a ``capture.insert``. ``created_offline`` = no inserter poll within ``offline_window_s``."""
    last_poll = _cursor_row(conn)["last_poll_at"]
    offline = (not fresh) and (last_poll is None or now - last_poll > cfg.offline_window_s)
    cur = conn.execute(
        "INSERT INTO events(type, capture_id, payload, created_at, created_offline, fresh)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (INSERT, capture_id, json.dumps(payload, ensure_ascii=False), now, int(offline), int(fresh)),
    )
    seq = int(cur.lastrowid)
    cap.update(conn, capture_id, now=now, last_event_seq=seq)
    log.info(
        "event appended", extra={"capture_id": capture_id, "seq": seq, "offline": offline, "fresh": fresh}
    )
    return seq


def append_review_changed(conn: sqlite3.Connection, capture_id: str, now: float) -> int:
    cur = conn.execute(
        "INSERT INTO events(type, capture_id, payload, created_at) VALUES (?, ?, ?, ?)",
        (REVIEW_CHANGED, capture_id, json.dumps({"capture_id": capture_id}), now),
    )
    return int(cur.lastrowid)


def pending_insert(conn: sqlite3.Connection, capture_id: str) -> int | None:
    row = conn.execute(
        "SELECT seq FROM events WHERE type=? AND capture_id=? AND acked_at IS NULL ORDER BY seq DESC LIMIT 1",
        (INSERT, capture_id),
    ).fetchone()
    return row[0] if row else None


# --- lease -----------------------------------------------------------------------------------------------


def touch(
    conn: sqlite3.Connection, cfg: Config, instance: str, role: str, now: float, may_take: bool = True
) -> str:
    """Record a poll; returns the lease this instance holds now (``inserter`` or ``observer``).

    ``may_take=False`` only renews: a free lease is not taken (a poll that started as holder and lost the
    lease to a release must not grab it back from the instance that is replacing it)."""
    conn.execute(
        "INSERT INTO instances(instance, first_seen_at, last_seen_at) VALUES (?, ?, ?)"
        " ON CONFLICT(instance) DO UPDATE SET last_seen_at=excluded.last_seen_at",
        (instance, now, now),
    )
    if role != "inserter":
        return "observer"
    c = _cursor_row(conn)
    holder, seen = c["lease_instance"], c["lease_seen_at"]
    # Sticky (wave-2 cross-feature ruling): the holder keeps the lease until it is silent for longer than
    # lease_timeout_s. Any other instance polling as inserter meanwhile is an observer.
    free = holder is None or seen is None or now - seen > cfg.lease_timeout_s
    take = holder == instance or (free and may_take)
    if take:
        if holder != instance:
            log.info("lease taken", extra={"instance": instance, "previous": holder})
        conn.execute(
            "UPDATE cursors SET lease_instance=?, lease_seen_at=?, last_poll_at=? WHERE role='inserter'",
            (instance, now, now),
        )
        return "inserter"
    conn.execute("UPDATE cursors SET last_poll_at=? WHERE role='inserter'", (now,))
    return "observer"


def release(conn: sqlite3.Connection, instance: str) -> bool:
    """F6b: the holder gives the lease up (clean shutdown). A non-holder's release is a no-op.

    Its unacked inserts are unbound at once (a clean shutdown is not coming back for them); the next holder
    gets them with ``redelivery: true``: the old instance may have inserted without acking."""
    c = _cursor_row(conn)
    if c["lease_instance"] != instance:
        return False
    conn.execute("UPDATE cursors SET lease_instance=NULL, lease_seen_at=NULL WHERE role='inserter'")
    conn.execute(
        "UPDATE events SET delivered_at=NULL WHERE type=? AND acked_at IS NULL AND delivered_to=?",
        (INSERT, instance),
    )
    log.info("lease released", extra={"instance": instance})
    return True


def holder(conn: sqlite3.Connection, cfg: Config, now: float) -> tuple[str, float] | None:
    """``(instance, last_seen_s)`` of the current holder, or None when there is none or it went silent."""
    c = _cursor_row(conn)
    if c["lease_instance"] is None or c["lease_seen_at"] is None:
        return None
    age = max(0.0, now - c["lease_seen_at"])
    if age > cfg.lease_timeout_s:
        return None
    return c["lease_instance"], age


# --- delivery --------------------------------------------------------------------------------------------


def _event_json(row: sqlite3.Row, cfg: Config, now: float) -> dict[str, Any]:
    ev: dict[str, Any] = {
        "seq": row["seq"],
        "type": row["type"],
        "capture_id": row["capture_id"],
        "created_at": iso(row["created_at"]),
        "payload": json.loads(row["payload"]),
    }
    if row["type"] == INSERT:
        offline = bool(row["created_offline"])
        ev["created_offline"] = offline
        ev["stale"] = (not row["fresh"]) and (offline or now - row["created_at"] > cfg.stale_after_s)
        ev["redelivery"] = bool(row["redelivery"])
    return ev


def max_seq(conn: sqlite3.Connection) -> int:
    return conn.execute("SELECT coalesce(max(seq), 0) FROM events").fetchone()[0]


def advance_cursor(conn: sqlite3.Connection) -> int:
    c = _cursor_row(conn)
    first = conn.execute(
        "SELECT min(seq) FROM events WHERE type=? AND acked_at IS NULL", (INSERT,)
    ).fetchone()[0]
    limit = c["delivered_seq"] if first is None else min(first - 1, c["delivered_seq"])
    new = max(c["seq"], limit)
    if new != c["seq"]:
        conn.execute("UPDATE cursors SET seq=? WHERE role='inserter'", (new,))
    return new


@dataclass
class Batch:
    events: list[dict]
    lease: str
    cursor: int


def fetch(conn: sqlite3.Connection, cfg: Config, lease: str, after: int, now: float) -> Batch:
    """Events for one poll. ``after`` for an observer is resolved by :func:`observer_start`."""
    if lease == "inserter":
        cur = _cursor_row(conn)
        c, me = cur["seq"], cur["lease_instance"]
        rows = conn.execute(
            "SELECT * FROM events WHERE seq > ?"
            " AND ((type=? AND acked_at IS NULL) OR (type!=? AND seq > ?))"
            " ORDER BY seq LIMIT ?",
            (c, INSERT, INSERT, after, cfg.poll_batch),
        ).fetchall()
        rows = _bind(conn, cfg, rows, me, now)
        if rows:
            top = rows[-1]["seq"]
            conn.execute(
                "UPDATE cursors SET delivered_seq=max(delivered_seq, ?) WHERE role='inserter'", (top,)
            )
            c = advance_cursor(conn)
            return Batch([_event_json(r, cfg, now) for r in rows], lease, max(c, top))
        return Batch([], lease, max(c, min(after, max_seq(conn))))
    rows = conn.execute(
        "SELECT * FROM events WHERE seq > ? AND type=? ORDER BY seq LIMIT ?",
        (after, REVIEW_CHANGED, cfg.poll_batch),
    ).fetchall()
    top = rows[-1]["seq"] if rows else after
    return Batch([_event_json(r, cfg, now) for r in rows], lease, top)


def _bind(
    conn: sqlite3.Connection, cfg: Config, rows: list[sqlite3.Row], me: str, now: float
) -> list[sqlite3.Row]:
    """Keep the rows up to the first insert still in flight with another instance; bind the inserts to ``me``.

    Re-reads the bound rows so ``redelivery`` is current in the returned JSON."""
    out: list[sqlite3.Row] = []
    for r in rows:
        if r["type"] == INSERT:
            to, at = r["delivered_to"], r["delivered_at"]
            if to is not None and to != me and at is not None and now - at < cfg.inflight_timeout_s:
                break  # in flight with another instance: nothing after it either (order)
            if to is None:
                conn.execute(
                    "UPDATE events SET delivered_to=?, delivered_at=? WHERE seq=?", (me, now, r["seq"])
                )
            elif to != me:
                log.warning(
                    "insert redelivered to a new instance",
                    extra={"capture_id": r["capture_id"], "seq": r["seq"], "from": to, "to": me},
                )
                conn.execute(
                    "UPDATE events SET delivered_to=?, delivered_at=?, redelivery=1 WHERE seq=?",
                    (me, now, r["seq"]),
                )
            if to != me:
                r = conn.execute("SELECT * FROM events WHERE seq=?", (r["seq"],)).fetchone()
        out.append(r)
    return out


def observer_start(conn: sqlite3.Connection, after: int) -> int:
    """Observers with no position start from now (no replay of old ``review.changed``)."""
    return max_seq(conn) if after <= 0 else after


# --- acks ------------------------------------------------------------------------------------------------

_ACK_TO_STATE = {
    "inserted": "inserted",
    "duplicate": "inserted",
    "inboxed": "inboxed",
    "failed": "insert_failed",
}


@dataclass
class AckOutcome:
    capture_id: str
    status: str
    state_changed: bool
    alert: dict | None  # set when the capture turned red (failed ack): the caller raises the alert


def ack(conn: sqlite3.Connection, cfg: Config, seq: int, body: dict, now: float) -> AckOutcome:
    row = conn.execute("SELECT * FROM events WHERE seq=?", (seq,)).fetchone()
    if row is None or row["type"] != INSERT:
        raise EventError(404, "NOT_FOUND", f"no capture.insert event with seq {seq}")
    status, instance = body["status"], body["instance"]
    if row["acked_at"] is not None:
        if row["ack_status"] == status:
            return AckOutcome(row["capture_id"], status, False, None)
        raise EventError(
            409, "ACK_CONFLICT", f"seq {seq} was already acked {row['ack_status']!r}; the first ack wins"
        )
    c = _cursor_row(conn)
    # F6b review B1: the instance the insert is bound to may ack it even if it lost the lease meanwhile.
    if c["lease_instance"] != instance and row["delivered_to"] != instance:
        raise EventError(409, "NOT_LEASE_HOLDER", f"instance {instance} does not hold the inserter lease")
    if c["lease_instance"] == instance:  # any request from the holder renews the lease
        conn.execute("UPDATE cursors SET lease_seen_at=?, last_poll_at=? WHERE role='inserter'", (now, now))
    conn.execute(
        "UPDATE events SET acked_at=?, ack_status=?, ack_instance=?, ack_body=? WHERE seq=?",
        (now, status, instance, json.dumps(body, ensure_ascii=False), seq),
    )
    conn.execute("UPDATE cursors SET delivered_seq=max(delivered_seq, ?) WHERE role='inserter'", (seq,))
    advance_cursor(conn)

    capture_id = row["capture_id"]
    crow = cap.get_row(conn, capture_id)
    if crow is None or crow["last_event_seq"] != seq or crow["state"] != "delivering":
        log.warning(
            "ack for a superseded event; capture state unchanged",
            extra={"capture_id": capture_id, "seq": seq, "state": crow["state"] if crow else None},
        )
        return AckOutcome(capture_id, status, False, None)
    to = _ACK_TO_STATE[status]
    if status != "failed":
        cap.transition(conn, capture_id, "delivering", to, now=now)
        return AckOutcome(capture_id, status, True, None)

    err = body.get("error") or {"code": "INSERT_FAILED", "message": "no error body"}
    code = "WARP_FAILED" if err.get("code") == "WARP_FAILED" else "INSERT_FAILED"
    result = json.loads(crow["result"])
    sys_reasons = [r for r in result["system"]["reasons"] if r != code] + [code]
    result["system"] = system_level(sys_reasons).as_dict()
    result["level"] = "red"
    result["display"]["color_rgb"] = RED
    cols = cap.result_columns(result)
    cols["audit"] = False
    cap.transition(
        conn,
        capture_id,
        "delivering",
        to,
        now=now,
        last_error={"code": str(err.get("code", code)), "message": str(err.get("message", ""))},
        **cols,
    )
    cap.record_error(conn, code, f"device: {err.get('code')}: {err.get('message', '')}", capture_id, now)
    alert = {
        "capture_id": capture_id,
        "level": "red",
        "reasons": result["system"]["reasons"],
        "title": result["display"]["clip_name"],
    }
    return AckOutcome(capture_id, status, True, alert)


# --- redeliver, recovery, retention ----------------------------------------------------------------------

REDELIVERABLE = frozenset({"inboxed", "insert_failed", "inserted"})


def payload_for(row: sqlite3.Row) -> dict:
    result = json.loads(row["result"])
    cdir = Path(row["dir"])
    clip = cdir / "clip.wav"
    if not row["clip_len_s"] or row["clip_len_s"] <= 0:
        raise ValueError(f"capture {row['capture_id']}: no clip_len_s; an insert event needs it (event.v1)")
    return insert_payload(
        result,
        clip_path=str(clip if clip.exists() else cdir / "buffer.wav"),
        clip_len_s=row["clip_len_s"],
        result_ref=row["result_ref"] or "none",
    )


def redeliver(conn: sqlite3.Connection, cfg: Config, capture_id: str, force: bool, now: float) -> int:
    row = cap.get_row(conn, capture_id)
    if row is None:
        raise EventError(404, "NOT_FOUND", f"no capture {capture_id}")
    pending = pending_insert(conn, capture_id)
    if pending is not None:
        return pending  # ruling A7: the identical pending event
    state = row["state"]
    if state not in REDELIVERABLE:
        raise EventError(409, "BAD_STATE", f"cannot redeliver a capture in state {state}")
    if state == "inserted" and not force:
        raise EventError(409, "BAD_STATE", "capture is already inserted; redeliver with force=true")
    cap.transition(conn, capture_id, state, "delivering", now=now)
    return append_insert(conn, cfg, capture_id, payload_for(row), now, fresh=True)


def recover(conn: sqlite3.Connection, cfg: Config, now: float) -> dict[str, int]:
    """Startup: ``analyzing`` rows go back to ``received`` (attempts kept); ``delivering`` rows with no
    pending insert get one (test plan M06, invariant I1)."""
    out = {"requeued": 0, "reappended": 0}
    for (cid,) in conn.execute("SELECT capture_id FROM captures WHERE state='analyzing'").fetchall():
        cap.transition(conn, cid, "analyzing", "received", now=now)
        out["requeued"] += 1
    for row in conn.execute("SELECT * FROM captures WHERE state='delivering'").fetchall():
        if pending_insert(conn, row["capture_id"]) is None and row["result"]:
            append_insert(conn, cfg, row["capture_id"], payload_for(row), now)
            out["reappended"] += 1
    advance_cursor(conn)
    return out


def prune(conn: sqlite3.Connection, cfg: Config, now: float) -> int:
    """Delete events older than the retention that are done (acked, or not an insert, and below the cursor).
    Unacked inserts are never pruned."""
    cutoff = now - cfg.events_retention_days * 86400
    c = _cursor_row(conn)["seq"]
    cur = conn.execute(
        "DELETE FROM events WHERE created_at < ? AND seq <= ? AND (type!=? OR acked_at IS NOT NULL)",
        (cutoff, c, INSERT),
    )
    return cur.rowcount
