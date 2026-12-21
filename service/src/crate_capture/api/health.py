"""``GET /v1/health``, ``/v1/ready``, ``/v1/status`` (spec §3.1, amendment B1, ruling A10)."""

from __future__ import annotations

import json

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .. import __version__, alerts, events, sync
from ..app import AppContext, error_response
from ..config import ConfigError, check_library_path
from ..store.captures import NON_FINAL, STATES, iso

router = APIRouter(prefix="/v1")

_WRONG_BPM = ("wrong", "double", "half")
_WRONG_KEY = ("wrong", "relative")


def _ctx(request: Request) -> AppContext:
    return request.app.state.ctx


@router.get("/health")
def health(request: Request) -> dict:
    ctx = _ctx(request)
    return {
        "ok": True,
        "version": __version__,
        "calibrating": ctx.thresholds.calibrating,
        "pipeline": ctx.pipeline.name,
        "library_dir": str(ctx.cfg.library_dir),
    }


def ready_checks(ctx: AppContext) -> dict[str, dict]:
    checks: dict[str, tuple[bool, str]] = {}
    try:
        ctx.store.ping()
        checks["db"] = (True, str(ctx.cfg.db_path))
    except Exception as e:
        checks["db"] = (False, f"{type(e).__name__}: {e}")
    try:
        check_library_path(ctx.cfg.library_dir)
        ok = ctx.library.writable()
        checks["library"] = (ok, str(ctx.cfg.library_dir) + ("" if ok else " is not writable"))
    except ConfigError as e:
        checks["library"] = (False, str(e))
    try:
        free = ctx.library.free_bytes()
        checks["disk"] = (
            free >= ctx.cfg.disk_min_bytes,
            f"{free / 1e9:.1f} GB free (min {ctx.cfg.disk_min_bytes / 1e9:.1f})",
        )
    except OSError as e:
        checks["disk"] = (False, str(e))
    checks.update(ctx.pipeline.checks())
    return {k: {"ok": ok, "detail": detail} for k, (ok, detail) in checks.items()}


@router.get("/ready")
def ready(request: Request):
    ctx = _ctx(request)
    checks = ready_checks(ctx)
    failing = [k for k, v in checks.items() if not v["ok"]]
    if failing:
        return error_response(
            503,
            "NOT_READY",
            "failing checks: " + ", ".join(failing),
            True,
            checks=checks,
            pipeline=ctx.pipeline.name,
        )
    return JSONResponse({"ok": True, "checks": checks, "pipeline": ctx.pipeline.name})


@router.get("/status")
def status(request: Request) -> dict:
    ctx = _ctx(request)
    now = ctx.now()
    with ctx.store.read() as conn:
        counts = {
            s: n
            for s, n in conn.execute("SELECT state, count(*) FROM captures GROUP BY state")
            if s in STATES
        }
        oldest = conn.execute(
            f"SELECT min(created_at) FROM captures WHERE state IN ({','.join('?' * len(NON_FINAL))})",
            tuple(NON_FINAL),
        ).fetchone()[0]
        h = events.holder(conn, ctx.cfg, now)
        unacked = conn.execute(
            "SELECT count(*) FROM events WHERE type=? AND acked_at IS NULL", (events.INSERT,)
        ).fetchone()[0]
        backlog = sync.backlog(conn, ctx.cfg)
        errs = conn.execute(
            "SELECT at, code, message, capture_id FROM errors ORDER BY id DESC LIMIT 10"
        ).fetchall()
        review = dict(
            conn.execute(
                "SELECT level, count(*) FROM captures"
                " WHERE needs_review=1 AND level IN ('red','yellow') GROUP BY level"
            ).fetchall()
        )
        audits = [json.loads(b) for (b,) in conn.execute("SELECT body FROM reviews WHERE source='audit'")]
    wrong_green = sum(
        1 for b in audits if b.get("bpm_verdict") in _WRONG_BPM or b.get("key_verdict") in _WRONG_KEY
    )
    warnings = []
    if ctx.pipeline.name == "stub":
        warnings.append("STUB_PIPELINE")
    if not alerts.IMPLEMENTED:
        warnings.append("ALERTS_NOT_IMPLEMENTED")
    if not sync.IMPLEMENTED and ctx.cfg.sync_dir is not None:
        warnings.append("SYNC_NOT_IMPLEMENTED")
    return {
        "counts": counts,
        "oldest_non_final_age_s": None if oldest is None else round(max(0.0, now - oldest), 3),
        "inserter": None if h is None else {"instance": h[0], "last_seen_s": round(h[1], 3)},
        "unacked_events": unacked,
        "sync_backlog": backlog,
        "last_errors": [
            {"code": r["code"], "message": r["message"], "at": iso(r["at"]), "capture_id": r["capture_id"]}
            for r in errs
        ],
        "audit": {"n": len(audits), "wrong_green": wrong_green},
        "needs_review": {"red": review.get("red", 0), "yellow": review.get("yellow", 0)},
        "pipeline": ctx.pipeline.name,
        "warnings": warnings,
    }
