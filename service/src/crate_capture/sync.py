"""Sync-folder copy-out (R6). F6 ships a stub; F16 replaces this module.

Contract F16 keeps: ``enqueue(capture_id)`` after a capture is persisted (never blocks insertion) and
``backlog(conn, cfg) -> int`` for ``/status.sync_backlog``. The stub copies nothing. With no ``sync_dir``
configured the backlog is 0; with one configured it honestly reports every unsynced capture.
"""

from __future__ import annotations

import sqlite3

from .config import Config
from .logging import get_logger

log = get_logger("sync")

IMPLEMENTED = False


def enqueue(capture_id: str) -> None:
    log.debug("sync not implemented (F16)", extra={"capture_id": capture_id})


def backlog(conn: sqlite3.Connection, cfg: Config) -> int:
    if cfg.sync_dir is None:
        return 0
    return conn.execute("SELECT count(*) FROM captures WHERE synced_at IS NULL").fetchone()[0]
