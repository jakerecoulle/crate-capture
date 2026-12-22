"""Parent side of the analysis child: spawn, boot handshake, one job at a time, kill on any doubt."""

from __future__ import annotations

import json
import multiprocessing as mp
import os
import time
import uuid
from typing import Any

from ..logging import get_logger
from .child import child_main

log = get_logger("worker")

MAX_MSG = 32 * 1024 * 1024
"""A reply larger than this is a protocol failure (T33 oversize): the child is killed."""


class ChildError(RuntimeError):
    """A job did not produce a usable reply. ``kind``: crash | timeout | garbage | stopped."""

    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


class ChildBootError(RuntimeError):
    """The child could not load its models (missing or corrupt weights, import error, crash at boot)."""


class ChildProcess:
    def __init__(self, factory: str, factory_args: dict | None = None, *, nice: int = 10):
        self.factory, self.factory_args, self.nice = factory, dict(factory_args or {}), nice
        self.proc: mp.process.BaseProcess | None = None
        self.conn: Any = None
        self.info: dict = {}
        self.jobs = 0
        self.maxrss = 0

    # --- lifecycle ---

    def start(self, boot_timeout_s: float) -> dict:
        ctx = mp.get_context("spawn")
        parent, child = ctx.Pipe(duplex=True)
        self.proc = ctx.Process(
            target=child_main,
            args=(child, self.factory, self.factory_args, os.getpid(), self.nice),
            name="crate-analysis",
            daemon=True,
        )
        self.proc.start()
        child.close()
        self.conn = parent
        try:
            msg = self._wait(None, boot_timeout_s)
        except ChildError as e:
            self.kill()
            raise ChildBootError(f"child died during boot ({e.kind}): {e}") from e
        if msg.get("type") == "boot_error":
            self.kill()
            raise ChildBootError(str(msg.get("error")))
        if msg.get("type") != "ready":
            self.kill()
            raise ChildBootError(f"unexpected boot message {msg.get('type')!r}")
        self.info = msg
        self.maxrss = int(msg.get("maxrss") or 0)
        log.info(
            "analysis child ready",
            extra={"pid": msg.get("pid"), "load_count": msg.get("load_count"), "factory": self.factory},
        )
        return msg

    @property
    def alive(self) -> bool:
        return self.proc is not None and self.proc.is_alive()

    @property
    def pid(self) -> int | None:
        return self.proc.pid if self.proc else None

    def kill(self) -> None:
        if self.proc is not None:
            if self.proc.is_alive():
                self.proc.kill()
            try:
                self.proc.join(timeout=5)
            except AssertionError:  # stop() raced a boot: the process was created but not started yet
                pass
        if self.conn is not None:
            try:
                self.conn.close()
            except OSError:
                pass

    def stop(self, timeout_s: float = 2.0) -> None:
        """Graceful: ask, wait, then kill (recycle and service stop)."""
        if self.alive and self.conn is not None and not self.conn.closed:
            try:
                self.conn.send_bytes(b'{"type":"stop"}')
                self.proc.join(timeout=timeout_s)  # type: ignore[union-attr]
            except (OSError, ValueError):
                pass
        self.kill()

    # --- jobs ---

    def run(self, job: dict, timeout_s: float) -> dict:
        """Send one job and wait for its reply. Any failure kills the child and raises :class:`ChildError`."""
        if not self.alive or self.conn is None or self.conn.closed:
            raise ChildError("crash", "child is not running")
        job = {"job_id": uuid.uuid4().hex, **job}
        try:
            self.conn.send_bytes(json.dumps(job).encode())
        except (OSError, ValueError) as e:
            self.kill()
            raise ChildError("crash", f"send failed: {e}") from e
        try:
            reply = self._wait(job["job_id"], timeout_s)
        except ChildError:
            self.kill()
            raise
        self.jobs += 1
        self.maxrss = max(self.maxrss, int(reply.get("maxrss") or 0))
        return reply

    def _wait(self, job_id: str | None, timeout_s: float) -> dict:
        conn = self.conn  # kill() from another thread (service stop) closes it: every use below may fail
        if conn is None:
            raise ChildError("crash", "child connection closed")
        deadline = time.monotonic() + timeout_s
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise ChildError("timeout", f"no reply within {timeout_s:.1f} s")
            try:
                ready = conn.poll(min(0.2, left))
                raw = conn.recv_bytes(MAX_MSG) if ready else None
            except (EOFError, OSError, ValueError) as e:
                raise ChildError("crash", self._death(f"pipe closed: {type(e).__name__}")) from e
            if raw is not None:
                try:
                    msg = json.loads(raw)
                    if not isinstance(msg, dict):
                        raise ValueError("not an object")
                except ValueError as e:
                    raise ChildError("garbage", f"unparseable reply ({len(raw)} bytes)") from e
                if job_id is not None and msg.get("job_id") != job_id:
                    log.warning("stale reply ignored", extra={"want": job_id, "got": msg.get("job_id")})
                    continue  # T35: a reply to another job is never credited
                return msg
            proc = self.proc
            if proc is not None and not proc.is_alive():
                try:
                    if conn.poll(0):
                        continue  # a last reply is still in the pipe
                except (OSError, ValueError):
                    pass
                raise ChildError("crash", self._death("child exited"))

    def _death(self, what: str) -> str:
        code = None
        if self.proc is not None:
            try:
                self.proc.join(timeout=1)
            except AssertionError:
                pass
            code = self.proc.exitcode
        return f"{what} (exit code {code})"
