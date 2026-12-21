"""FastAPI application (spec §3.1): lifespan, Host/Origin guards, ``error.v1``, router auto-include.

``create_app(config, pipeline=..., clock=...)``. Every module in ``crate_capture.api`` that defines ``router``
is included (spec §2), so F12/F17 add endpoints without editing this file.
"""

from __future__ import annotations

import asyncio
import importlib
import pkgutil
import threading
import time
from collections.abc import Callable, Iterable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import ASGIApp, Receive, Scope, Send

from . import __version__, alerts, events, sync
from .config import Config, load_config
from .library import Library
from .logging import get_logger
from .scoring import Thresholds, load_thresholds
from .store import captures as cap
from .store.db import Store

log = get_logger("app")


class ApiError(Exception):
    """Raised by handlers; rendered as ``error.v1``."""

    def __init__(self, status: int, code: str, message: str, retryable: bool = False, **extra: Any):
        super().__init__(message)
        self.status, self.code, self.message, self.retryable, self.extra = (
            status,
            code,
            message,
            retryable,
            extra,
        )


def error_response(status: int, code: str, message: str, retryable: bool, **extra: Any) -> JSONResponse:
    body: dict[str, Any] = {"error": {"code": code, "message": message, "retryable": retryable}}
    body.update(extra)
    return JSONResponse(body, status_code=status)


class Pipeline(Protocol):
    name: str

    def start(self, ctx: AppContext) -> None: ...
    def stop(self) -> None: ...
    def kick(self) -> None: ...
    def checks(self) -> dict[str, tuple[bool, str]]: ...


@dataclass
class AppContext:
    cfg: Config
    store: Store
    library: Library
    hub: events.EventHub
    thresholds: Thresholds
    pipeline: Pipeline
    clock: Callable[[], float] = time.time
    ingest_lock: threading.Lock = field(default_factory=threading.Lock)
    last_progress: float = field(default_factory=time.monotonic)
    """Monotonic time of the pipeline's last finalised capture (or of the start): /ready's queue check."""
    stopping: bool = False
    """F6b: set on SIGTERM/SIGINT; parked long-polls return at once."""

    def begin_shutdown(self) -> None:
        """Signal-handler safe: a flag and a thread-safe wake-up."""
        self.stopping = True
        self.hub.notify()

    def now(self) -> float:
        return self.clock()

    def cut_clip(self, buffer: Path, in_frame: int, out_frame: int, dst: Path) -> float:
        """``clip.wav`` = the exact region. Seam for F12 (F7's ``audio/cut.py``) and fault tests."""
        return self.library.write_region(buffer, in_frame, out_frame, dst)

    def record_error(self, code: str, message: str, capture_id: str | None = None) -> None:
        """Best effort: an error while recording an error is only logged."""
        try:
            with self.store.tx() as conn:
                cap.record_error(conn, code, message, capture_id, self.now())
        except Exception:
            log.exception("could not record error", extra={"capture_id": capture_id, "code": code})

    def raise_alert(self, *, capture_id: str, level: str, reasons: list[str], title: str) -> None:
        try:
            ok = alerts.notify(capture_id=capture_id, level=level, reasons=reasons, title=title)
        except Exception as e:  # an alert failure never breaks delivery
            log.exception("alert raised an exception", extra={"capture_id": capture_id})
            ok, title = False, f"{title} ({type(e).__name__})"
        if not ok:
            self.record_error("ALERT_FAILED", f"{level} capture not notified: {title}", capture_id)

    def after_delivery(self, capture_id: str) -> None:
        """After the result + event commit: wake pollers, alert on non-green, queue the sync copy."""
        self.last_progress = time.monotonic()
        self.hub.notify()
        with self.store.read() as conn:
            row = cap.get_row(conn, capture_id)
        if row is not None and row["level"] in ("yellow", "red"):
            payload = events.payload_for(row)
            self.raise_alert(
                capture_id=capture_id,
                level=row["level"],
                reasons=payload["reasons"],
                title=payload["clip_name"],
            )
        sync.configure(self)
        sync.enqueue(capture_id)


class AlreadyRunning(RuntimeError):
    pass


def _single_instance_lock(state_dir: Path):  # noqa: ANN202
    """``flock`` on ``<state>/service.lock`` for the process lifetime; a second service exits."""
    import fcntl

    state_dir.mkdir(parents=True, exist_ok=True)
    f = open(state_dir / "service.lock", "a")  # noqa: SIM115
    try:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as e:
        f.close()
        raise AlreadyRunning(f"another crate-capture service is running on {state_dir}") from e
    return f


def include_routers(app: FastAPI, packages: Iterable[str]) -> list[str]:
    names = []
    for pkg_name in packages:
        pkg = importlib.import_module(pkg_name)
        for m in sorted(pkgutil.iter_modules(pkg.__path__), key=lambda m: m.name):
            mod = importlib.import_module(f"{pkg_name}.{m.name}")
            router = getattr(mod, "router", None)
            if router is not None:
                app.include_router(router)
                names.append(f"{pkg_name}.{m.name}")
    return names


class _Guard:
    """Host / Origin / Sec-Fetch-Site guard as pure ASGI middleware.

    Not ``@app.middleware("http")``: BaseHTTPMiddleware wraps ``receive``, and a parked long-poll could then
    never see the client's disconnect (F6b: a crashed device kept renewing its lease from a dead poll)."""

    def __init__(self, app: ASGIApp, cfg: Config) -> None:
        self.app, self.cfg = app, cfg

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        host = headers.get("host", "")
        resp = None
        if host not in self.cfg.allowed_hosts:
            resp = error_response(421, "MISDIRECTED", f"Host {host!r} not accepted", False)
        elif scope["path"].startswith("/v1/events") and headers.get("sec-fetch-site") in (
            "cross-site",
            "same-site",
        ):
            # review N3: a web page's no-cors GET (<img src=...>) carries no Origin; browsers add Sec-Fetch-*.
            # The device (Node) sends none, the extension never calls /events.
            resp = error_response(403, "FORBIDDEN_ORIGIN", "cross-site request to the event log", False)
        else:
            origin = headers.get("origin")
            if origin is not None and origin not in self.cfg.allowed_origins:
                resp = error_response(403, "FORBIDDEN_ORIGIN", f"Origin {origin!r} not allowed", False)
        if resp is not None:
            await resp(scope, receive, send)
            return
        await self.app(scope, receive, send)


def create_app(
    config: Config | None = None,
    *,
    pipeline: Pipeline | None = None,
    clock: Callable[[], float] | None = None,
    thresholds: Thresholds | None = None,
    api_packages: Iterable[str] = ("crate_capture.api",),
) -> FastAPI:
    cfg = config or load_config()
    if pipeline is None:
        from .pipeline import AnalysisPipeline

        pipeline = AnalysisPipeline()
    library = Library(cfg.library_dir)
    library.ensure()
    store = Store(cfg.db_path)
    store.migrate()
    ctx = AppContext(
        cfg=cfg,
        store=store,
        library=library,
        hub=events.EventHub(),
        thresholds=thresholds or load_thresholds(),
        pipeline=pipeline,
        clock=clock or time.time,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        lock = _single_instance_lock(cfg.state_dir)  # review N4: before the sweep and the requeue
        ctx.hub.bind(asyncio.get_running_loop())
        ctx.last_progress = time.monotonic()
        swept = library.sweep_tmp(cfg.tmp_sweep_min_age_s)
        with store.tx() as conn:
            rec = events.recover(conn, cfg, ctx.now())
            pruned = events.prune(conn, cfg, ctx.now())
        log.info(
            "service started",
            extra={
                "version": __version__,
                "pipeline": pipeline.name,
                "swept_tmp": swept,
                "pruned_events": pruned,
                "host": cfg.host,
                "port": cfg.port,
                "library": str(cfg.library_dir),
                **rec,
            },
        )
        alerts.set_failure_sink(ctx.record_error)  # F13: a failed summary records ALERT_FAILED
        pipeline.start(ctx)
        sync.kick_backlog(ctx)
        try:
            yield
        finally:
            pipeline.stop()
            alerts.shutdown()  # F13 A3: flush a pending summary before the DB closes
            store.close()
            lock.close()
            log.info("service stopped")

    app = FastAPI(
        title="crate-capture", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None
    )
    app.state.ctx = ctx

    app.add_middleware(_Guard, cfg=cfg)

    @app.exception_handler(ApiError)
    async def _api_error(request: Request, exc: ApiError):
        return error_response(exc.status, exc.code, exc.message, exc.retryable, **exc.extra)

    @app.exception_handler(events.EventError)
    async def _event_error(request: Request, exc: events.EventError):
        return error_response(exc.status, exc.code, exc.message, exc.retryable)

    @app.exception_handler(cap.TransitionError)
    async def _transition_error(request: Request, exc: cap.TransitionError):
        return error_response(409, "BAD_STATE", str(exc), False)

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(request: Request, exc: StarletteHTTPException):
        code = {404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED"}.get(exc.status_code, "BAD_REQUEST")
        return error_response(exc.status_code, code, str(exc.detail), False)

    @app.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError):
        msg = "; ".join(f"{'.'.join(str(p) for p in e['loc'])}: {e['msg']}" for e in exc.errors())
        return error_response(400, "BAD_REQUEST", msg[:500], False)

    @app.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception):
        log.error("unhandled error", exc_info=exc, extra={"path": request.url.path})
        ctx.record_error("INTERNAL", f"{request.method} {request.url.path}: {type(exc).__name__}: {exc}")
        return error_response(500, "INTERNAL", "internal error (logged)", True)

    app.state.routers = include_routers(app, api_packages)
    return app
