"""SQLite store: one connection, WAL, serialized by a re-entrant lock (spec §3.3).

Every statement is short (no audio in the DB), so callers on the event loop use it directly; the stub
pipeline thread shares the same lock. ``tx()`` is ``BEGIN IMMEDIATE ... COMMIT`` and rolls back on any error.
"""

from __future__ import annotations

import re
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from importlib import resources
from pathlib import Path

from ..logging import get_logger

log = get_logger("store")

_MIGRATION = re.compile(r"^(\d{3})_[a-z0-9_]+\.sql$")


def migrations() -> list[tuple[int, str, str]]:
    """``(version, filename, sql)`` sorted by version, from ``store/migrations``."""
    out = []
    for entry in resources.files(__package__).joinpath("migrations").iterdir():
        m = _MIGRATION.match(entry.name)
        if m:
            out.append((int(m.group(1)), entry.name, entry.read_text()))
    out.sort()
    versions = [v for v, _, _ in out]
    if len(set(versions)) != len(versions):
        raise RuntimeError(f"duplicate migration numbers: {versions}")
    return out


class Store:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(path, isolation_level=None, check_same_thread=False, timeout=5.0)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=FULL")  # an acked capture survives power loss
        self.conn.execute("PRAGMA fullfsync=ON")  # macOS: F_FULLFSYNC, not just the drive cache
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.execute("PRAGMA busy_timeout=5000")
        self._depth = 0

    def migrate(self) -> list[int]:
        """Apply pending migrations; returns the versions applied."""
        applied: list[int] = []
        with self.lock:
            self.conn.execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at REAL)"
            )
            done = {r[0] for r in self.conn.execute("SELECT version FROM schema_migrations")}
            for version, name, sql in migrations():
                if version in done:
                    continue
                self.conn.execute("BEGIN IMMEDIATE")
                try:
                    for stmt in _split(sql):
                        self.conn.execute(stmt)
                    self.conn.execute(
                        "INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)",
                        (version, time.time()),
                    )
                    self.conn.execute("COMMIT")
                except BaseException:
                    self.conn.execute("ROLLBACK")
                    raise
                log.info("migration applied", extra={"migration": name})
                applied.append(version)
        return applied

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        """A write transaction. Nested calls join the outer transaction."""
        with self.lock:
            if self._depth:
                self._depth += 1
                try:
                    yield self.conn
                finally:
                    self._depth -= 1
                return
            self.conn.execute("BEGIN IMMEDIATE")
            self._depth = 1
            try:
                yield self.conn
                self._commit()
            except BaseException as e:
                self.conn.execute("ROLLBACK")
                self._depth = 0
                self._record_rejected(e)
                raise
            finally:
                self._depth = 0

    def _record_rejected(self, e: BaseException) -> None:
        from .captures import TransitionError, record_error

        if isinstance(e, TransitionError):
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                record_error(self.conn, "REJECTED_TRANSITION", str(e), e.capture_id)
                self.conn.execute("COMMIT")
            except sqlite3.Error:
                self.conn.execute("ROLLBACK")

    def _commit(self) -> None:
        """Separate method so fault-injection tests can make the commit fail."""
        self.conn.execute("COMMIT")

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        with self.lock:
            yield self.conn

    def ping(self) -> None:
        with self.lock:
            self.conn.execute("SELECT count(*) FROM captures").fetchone()
            if not self.path.exists():
                raise sqlite3.OperationalError(f"database file {self.path} is gone")

    def close(self) -> None:
        with self.lock:
            self.conn.close()


def _split(sql: str) -> list[str]:
    """Split a migration file into statements (no triggers or semicolons inside strings in our SQL)."""
    lines = [ln.split("--", 1)[0] for ln in sql.splitlines()]
    return [s.strip() for s in "\n".join(lines).split(";") if s.strip()]
