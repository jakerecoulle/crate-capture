"""Sync-folder copy-out (R6, F16): every delivered capture is copied to ``sync_dir/YYYY/MM/<id>/``.

Never on the critical path: ``after_delivery`` calls :func:`configure` (O(1) after the first call) and
:func:`enqueue` (a deque append). One daemon worker thread does the copies; no DB lock is held while copying.

Rules (wave-3 rulings A1-A10):

- Files in order ``clip.wav``, ``buffer.wav``, ``analysis-<n>.json``, then ``meta.json`` last as the
  completion marker. Only delivered captures are copied.
- Each file goes through a hidden tmp file in the destination folder (``.<name>.<pid>.<hex>.tmp``),
  hashed while copying, fsynced, re-read and compared, then renamed. ``buffer.wav`` must also match
  ``captures.sha256``. ``synced_at`` is set only after every file is in place and verified.
- The ``sync_dir`` root is never created. If it is missing (unmounted volume, cloud app not installed),
  not a folder, or overlaps the library: ``SYNC_DIR_INVALID``, nothing is copied, retried later.
- A full pass over every unsynced delivered capture runs at start and every ``sync_retry_s``.
- Errors ``SYNC_FAILED``, ``SYNC_DIR_INVALID``, ``SYNC_SOURCE_MISSING`` are info level, coalesced to one
  ``errors`` row per code (``/status.last_errors``). A missing source gives up after 3 passes and stays in
  the backlog.
- The library is only read. Changing ``sync_dir`` or deleting a synced folder does not re-copy (A5, A7).
"""

from __future__ import annotations

import collections
import enum
import hashlib
import os
import re
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from .config import Config
from .logging import get_logger

if TYPE_CHECKING:
    from .app import AppContext

log = get_logger("sync")

IMPLEMENTED = True

DELIVERED = ("delivering", "inserted", "inboxed", "dismissed", "insert_failed")
CODES = ("SYNC_FAILED", "SYNC_DIR_INVALID", "SYNC_SOURCE_MISSING")
CHUNK = 1024 * 1024
MIN_RETRY_S = 1.0
SOURCE_MISSING_PASSES = 3
LOG_EVERY_S = 3600.0
QUIET_S = 0.5
"""A copy starts only after this long without a new delivery and while no capture waits for analysis,
so the copy's disk and CPU never compete with the next insertion (R6: off the critical path)."""
MAX_DEFER_S = 60.0
"""A pipeline that stays busy longer than this (a stuck capture) does not hold sync back forever."""

_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_YEAR = re.compile(r"^\d{4}$")
_MONTH = re.compile(r"^(0[1-9]|1[0-2])$")
_ANALYSIS = re.compile(r"^analysis-(\d+)\.json$")
_TMP = re.compile(r"^\.(.+)\.(\d+)\.([0-9a-f]{12})\.tmp$")


class Outcome(enum.Enum):
    OK = "ok"  # copied (or verified identical) and marked synced
    SKIPPED = "skipped"  # nothing to do: unknown id, not delivered, already synced, given up
    DIR_INVALID = "SYNC_DIR_INVALID"
    FAILED = "SYNC_FAILED"
    SOURCE_MISSING = "SYNC_SOURCE_MISSING"


class SyncError(Exception):
    def __init__(self, outcome: Outcome, message: str):
        super().__init__(message)
        self.outcome = outcome


# --- OS hooks (monkeypatched by fault-injection tests) ---------------------------------------------------


def _replace(src: Path, dst: Path) -> None:
    os.replace(src, dst)


def _fsync(fd: int) -> None:
    from .library import _sync_fd

    _sync_fd(fd)


def _write(f, data: bytes) -> None:  # noqa: ANN001
    f.write(data)


# --- module API (kept from the F6 stub) ------------------------------------------------------------------

_lock = threading.Lock()
_current: Syncer | None = None


def configure(ctx: AppContext) -> None:
    """Start the worker for ``ctx`` (once). Called from ``AppContext.after_delivery``; never raises."""
    global _current
    try:
        cur = _current
        if cur is not None and cur.ctx is ctx:
            return
        with _lock:
            cur = _current
            if cur is not None and cur.ctx is ctx:
                return
            if cur is not None:
                cur.stop()
                _current = None
            if ctx.cfg.sync_dir is None:
                return
            s = Syncer(ctx)
            s.start()
            _current = s
    except Exception:
        log.exception("sync worker could not start")


def kick_backlog(ctx: AppContext) -> None:
    """Service start: start the worker now, so its first scan drains captures left unsynced by an earlier
    run even if nothing new is recorded. Returns at once (the scan runs on the worker thread)."""
    configure(ctx)


def enqueue(capture_id: str) -> None:
    """Queue a delivered capture. O(1): no file I/O, no DB, never raises. Without a worker (``sync_dir``
    unset) it is a no-op; the start-up scan finds anything missed."""
    try:
        cur = _current
        if cur is not None:
            cur.enqueue(capture_id)
    except Exception:
        log.exception("sync enqueue failed", extra={"capture_id": capture_id})


def current() -> Syncer | None:
    return _current


def shutdown() -> None:
    """Stop the worker (tests, bench)."""
    global _current
    with _lock:
        if _current is not None:
            _current.stop()
            _current = None


def backlog(conn: sqlite3.Connection, cfg: Config) -> int:
    """Captures not yet in the sync folder (every unsynced capture, delivered or not); 0 when off."""
    if cfg.sync_dir is None:
        return 0
    return conn.execute("SELECT count(*) FROM captures WHERE synced_at IS NULL").fetchone()[0]


# --- the worker ------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _Source:
    name: str
    path: Path
    sha256: str | None = None  # expected sha (buffer.wav: captures.sha256)


class Syncer:
    def __init__(
        self,
        ctx: AppContext,
        *,
        monotonic: Callable[[], float] = time.monotonic,
        quiet_s: float = QUIET_S,
        max_defer_s: float = MAX_DEFER_S,
    ):
        self.ctx = ctx
        self.cfg = ctx.cfg
        self._mono = monotonic
        self.quiet_s, self.max_defer_s = quiet_s, max_defer_s
        self._last_enqueue = time.monotonic()
        self._cond = threading.Condition()
        self._queue: collections.deque[str] = collections.deque()
        self._queued: set[str] = set()
        self._missing: dict[str, int] = {}  # SYNC_SOURCE_MISSING passes per capture
        self._next_scan = 0.0  # scan at the first tick
        self._rescan = False
        self._stopped = threading.Event()
        self._thread: threading.Thread | None = None
        self._last_log: dict[str, float] = {}
        self._busy = False
        self.attempts: collections.Counter[str] = collections.Counter()  # per capture (tests, bench)

    # -- lifecycle --

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="crate-sync", daemon=True)
        self._thread.start()
        log.info("sync worker started", extra={"sync_dir": str(self.cfg.sync_dir)})

    def stop(self, timeout: float = 0.0) -> None:
        self._stopped.set()
        with self._cond:
            self._cond.notify_all()
        if timeout and self._thread is not None:
            self._thread.join(timeout)

    def enqueue(self, capture_id: str) -> None:
        with self._cond:
            self._last_enqueue = time.monotonic()
            if capture_id not in self._queued:
                self._queued.add(capture_id)
                self._queue.append(capture_id)
            self._cond.notify()

    def kick(self, rescan: bool = False) -> None:
        """Wake the worker; ``rescan`` forces a full pass now (tests, bench, a future CLI)."""
        with self._cond:
            self._rescan = self._rescan or rescan
            self._cond.notify()

    def idle(self) -> bool:
        with self._cond:
            return not self._queue and not self._rescan and not self._busy

    def _run(self) -> None:
        while not self._stopped.is_set():
            try:
                wait = self.tick()
            except (sqlite3.ProgrammingError, sqlite3.OperationalError) as e:
                if self._stopped.is_set() or "closed" in str(e):
                    break  # the service stopped: the store is closed
                log.exception("sync pass failed")
                wait = MIN_RETRY_S
            except Exception:
                log.exception("sync pass failed")
                wait = MIN_RETRY_S
            with self._cond:
                if not self._queue and not self._rescan and not self._stopped.is_set():
                    self._cond.wait(wait)
        log.info("sync worker stopped")

    # -- scheduling --

    def tick(self) -> float:
        """Scan if due (or kicked), then drain the queue. Returns the seconds until the next scan."""
        retry = max(float(self.cfg.sync_retry_s), MIN_RETRY_S)
        with self._cond:
            due = self._rescan or self._mono() >= self._next_scan
            self._rescan = False
            self._busy = True
        try:
            if due:
                self._scan()
                self._next_scan = self._mono() + retry
            while not self._stopped.is_set():
                with self._cond:
                    if not self._queue:
                        break
                    cid = self._queue.popleft()
                    self._queued.discard(cid)
                if self.sync_capture(cid) is Outcome.DIR_INVALID:
                    with self._cond:  # the root is gone for everyone: the next scan refills the queue
                        self._queue.clear()
                        self._queued.clear()
                    break
        finally:
            with self._cond:
                self._busy = False
        return max(0.0, self._next_scan - self._mono())

    def _scan(self) -> None:
        marks = ",".join("?" * len(DELIVERED))
        with self.ctx.store.read() as conn:
            ids = [
                r[0]
                for r in conn.execute(
                    f"SELECT capture_id FROM captures WHERE synced_at IS NULL AND state IN ({marks})"
                    " ORDER BY created_at, capture_id",
                    DELIVERED,
                )
            ]
        for cid in ids:
            if self._missing.get(cid, 0) < SOURCE_MISSING_PASSES:
                self.enqueue(cid)

    # -- one capture --

    def sync_capture(self, capture_id: str) -> Outcome:
        """Copy one capture and mark it synced. Never raises for file problems; returns the outcome."""
        with self.ctx.store.read() as conn:
            row = conn.execute(
                "SELECT capture_id, state, sha256, dir, synced_at FROM captures WHERE capture_id=?",
                (capture_id,),
            ).fetchone()
        if row is None or row["synced_at"] is not None or row["state"] not in DELIVERED:
            return Outcome.SKIPPED
        if self._missing.get(capture_id, 0) >= SOURCE_MISSING_PASSES:
            return Outcome.SKIPPED
        self.attempts[capture_id] += 1
        try:
            self._wait_quiet()  # before any file or DB work, even the root check and its error row
            root = self._check_root()
            src_dir, rel = _layout(capture_id, Path(row["dir"]))
            sources = _sources(src_dir, row["sha256"])
            dst = _make_dirs(root, rel)
            _sweep_tmp(dst)
            copied = 0
            for s in sources:
                copied += _copy_verified(s, dst / s.name)
        except SyncError as e:
            return self._failed(capture_id, e.outcome, str(e))
        except OSError as e:
            return self._failed(capture_id, Outcome.FAILED, f"{type(e).__name__}: {e}")
        with self.ctx.store.tx() as conn:
            conn.execute(
                "UPDATE captures SET synced_at=?, updated_at=? WHERE capture_id=? AND synced_at IS NULL",
                (self.ctx.now(), self.ctx.now(), capture_id),
            )
        self._missing.pop(capture_id, None)
        log.info(
            "capture synced",
            extra={
                "capture_id": capture_id,
                "files": [s.name for s in sources],
                "bytes_copied": copied,
                "dest": str(dst),
            },
        )
        return Outcome.OK

    def _pipeline_busy(self) -> bool:
        with self.ctx.store.read() as conn:
            return (
                conn.execute(
                    "SELECT 1 FROM captures WHERE state IN ('received', 'analyzing') LIMIT 1"
                ).fetchone()
                is not None
            )

    def _wait_quiet(self) -> None:
        """Defer the copy while captures are arriving or being analysed (at most ``max_defer_s``)."""
        if self.quiet_s <= 0:
            return
        deadline = time.monotonic() + self.max_defer_s
        while not self._stopped.is_set() and time.monotonic() < deadline:
            if time.monotonic() - self._last_enqueue >= self.quiet_s and not self._pipeline_busy():
                return
            self._stopped.wait(0.05)

    def _check_root(self) -> Path:
        root = self.cfg.sync_dir
        if root is None:
            raise SyncError(Outcome.DIR_INVALID, "sync_dir is not set")
        if not root.is_dir():  # follows symlinks: a broken link or an unmounted volume is "absent"
            what = "is not a folder" if root.exists() else "does not exist (not created: A4)"
            raise SyncError(Outcome.DIR_INVALID, f"sync_dir {root} {what}")
        r, lib = root.resolve(), self.ctx.library.root.resolve()
        if r == lib or r.is_relative_to(lib) or lib.is_relative_to(r):
            raise SyncError(Outcome.DIR_INVALID, f"sync_dir {root} overlaps the library {lib}")
        if not os.access(r, os.W_OK | os.X_OK):  # stops the pass once, not one SYNC_FAILED per capture
            raise SyncError(Outcome.DIR_INVALID, f"sync_dir {root} is not writable")
        return r  # resolved once: the root itself may be a symlink (Dropbox, CloudStorage)

    def _failed(self, capture_id: str, outcome: Outcome, message: str) -> Outcome:
        if outcome is Outcome.SOURCE_MISSING:
            self._missing[capture_id] = self._missing.get(capture_id, 0) + 1
            if self._missing[capture_id] >= SOURCE_MISSING_PASSES:
                message += f" (gave up after {SOURCE_MISSING_PASSES} passes)"
        code = outcome.value
        try:
            with self.ctx.store.tx() as conn:
                record_coalesced(conn, code, message, capture_id, self.ctx.now())
        except sqlite3.Error:
            log.exception("could not record a sync error", extra={"capture_id": capture_id})
        now = self._mono()
        last = self._last_log.get(code)
        if last is None or now - last >= LOG_EVERY_S:
            self._last_log[code] = now
            log.warning("sync: %s", message, extra={"capture_id": capture_id, "code": code})
        return outcome


def record_coalesced(
    conn: sqlite3.Connection, code: str, message: str, capture_id: str | None, now: float
) -> None:
    """One ``errors`` row per sync code: ``count`` + 1, ``first_at`` kept, newest message (A8)."""
    old = conn.execute(
        "SELECT count, coalesce(first_at, at) FROM errors WHERE code=? ORDER BY id DESC LIMIT 1", (code,)
    ).fetchone()
    count, first = (old[0] + 1, old[1]) if old is not None else (1, now)
    conn.execute("DELETE FROM errors WHERE code=?", (code,))
    conn.execute(
        "INSERT INTO errors(at, code, message, capture_id, count, first_at) VALUES (?, ?, ?, ?, ?, ?)",
        (now, code, message[:500], capture_id, count, first),
    )


# --- file helpers ----------------------------------------------------------------------------------------


def _layout(capture_id: str, src_dir: Path) -> tuple[Path, tuple[str, str, str]]:
    """The library's ``YYYY/MM/<id>`` (same relative path in the sync folder), validated: no traversal."""
    rel = src_dir.parts[-3:]
    if (
        len(rel) != 3
        or not _YEAR.match(rel[0])
        or not _MONTH.match(rel[1])
        or rel[2] != capture_id
        or not _ID.match(capture_id)
    ):
        raise SyncError(Outcome.FAILED, f"unexpected library folder {src_dir}")
    return src_dir, (rel[0], rel[1], rel[2])


def _sources(src_dir: Path, buffer_sha: str) -> list[_Source]:
    """A1 order. ``buffer.wav`` and ``meta.json`` are required; ``clip.wav`` and analyses when present."""
    if not src_dir.is_dir():
        raise SyncError(Outcome.SOURCE_MISSING, f"library folder {src_dir} is gone")
    missing = [n for n in ("buffer.wav", "meta.json") if not (src_dir / n).is_file()]
    if missing:
        raise SyncError(Outcome.SOURCE_MISSING, f"{', '.join(missing)} missing in {src_dir}")
    out = []
    if (src_dir / "clip.wav").is_file():
        out.append(_Source("clip.wav", src_dir / "clip.wav"))
    out.append(_Source("buffer.wav", src_dir / "buffer.wav", buffer_sha))
    analyses = sorted(
        (int(m.group(1)), p.name) for p in src_dir.iterdir() if (m := _ANALYSIS.match(p.name)) and p.is_file()
    )
    out += [_Source(name, src_dir / name) for _, name in analyses]
    out.append(_Source("meta.json", src_dir / "meta.json"))
    return out


def _make_dirs(root: Path, rel: tuple[str, str, str]) -> Path:
    """Create ``YYYY``, ``MM``, ``<id>`` one level at a time, never the root or its ancestors. ``root`` is
    resolved; a symlink below it could send writes elsewhere, so any symlinked component is refused."""
    d = root
    for part in rel:
        d = d / part
        if d.is_symlink():
            raise SyncError(Outcome.DIR_INVALID, f"{d} is a symlink inside sync_dir; refusing to write")
        try:
            d.mkdir(exist_ok=True)
        except FileNotFoundError as e:  # the root vanished under us (volume unmounted)
            raise SyncError(Outcome.DIR_INVALID, f"sync_dir {root} disappeared: {e}") from e
        if not d.is_dir():
            raise SyncError(Outcome.FAILED, f"{d} exists and is not a folder")
        if not d.resolve().is_relative_to(root):
            raise SyncError(Outcome.DIR_INVALID, f"{d} resolves outside sync_dir {root}; refusing to write")
    return d


def _sweep_tmp(dst: Path) -> None:
    """Remove our own leftover tmp files (a crash mid-copy) in this capture's folder."""
    for p in dst.iterdir():
        if _TMP.match(p.name) and p.is_file():
            p.unlink(missing_ok=True)


def _sha(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK):
            h.update(chunk)
    return h.hexdigest()


def _sig(st: os.stat_result) -> tuple[int, int]:
    return st.st_size, st.st_mtime_ns


def _copy_verified(src: _Source, dst: Path) -> int:
    """Copy ``src`` to ``dst`` through a tmp file; returns bytes written (0 if ``dst`` was identical)."""
    try:
        before = src.path.stat()
    except FileNotFoundError as e:
        raise SyncError(Outcome.SOURCE_MISSING, f"{src.name} missing: {e}") from e
    if dst.is_file() and dst.stat().st_size == before.st_size:
        src_sha = _sha(src.path)
        if _sha(dst) == src_sha and (src.sha256 is None or src.sha256 == src_sha):
            return 0  # already there and identical: no rewrite
    tmp = dst.parent / f".{dst.name}.{os.getpid()}.{uuid.uuid4().hex[:12]}.tmp"
    h = hashlib.sha256()
    try:
        with open(src.path, "rb") as fi, open(tmp, "xb") as fo:
            while chunk := fi.read(CHUNK):
                h.update(chunk)
                _write(fo, chunk)
            fo.flush()
            try:
                _fsync(fo.fileno())
            except OSError as e:  # cloud/network folders may not support it: not fatal
                log.info("sync: fsync not supported", extra={"file": dst.name, "error": str(e)})
        sha = h.hexdigest()
        if _sig(src.path.stat()) != _sig(before):
            raise SyncError(Outcome.FAILED, f"{src.name} changed while it was copied")
        if src.sha256 is not None and sha != src.sha256:
            raise SyncError(Outcome.FAILED, f"{src.name} in the library does not match its recorded sha256")
        if _sha(tmp) != sha:
            raise SyncError(Outcome.FAILED, f"{src.name}: the copy does not match the source (sha256)")
        _replace(tmp, dst)
    except FileNotFoundError as e:
        if not src.path.exists():
            raise SyncError(Outcome.SOURCE_MISSING, f"{src.name} missing: {e}") from e
        raise
    finally:
        tmp.unlink(missing_ok=True)
    return before.st_size
