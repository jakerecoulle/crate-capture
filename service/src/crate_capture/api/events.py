"""``GET /v1/events`` (long-poll) and ``POST /v1/events/{seq}/ack`` (spec §3.3)."""

from __future__ import annotations

import asyncio
import json
import re
import time
from typing import Literal

from fastapi import APIRouter, Query, Request

from .. import contracts, events
from ..app import ApiError, AppContext

router = APIRouter(prefix="/v1")

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def _ctx(request: Request) -> AppContext:
    return request.app.state.ctx


@router.get("/events")
async def get_events(
    request: Request,
    role: Literal["inserter", "observer"],
    instance: str,
    after: int = Query(0),
    timeout: float | None = Query(None),
) -> dict:
    ctx = _ctx(request)
    cfg = ctx.cfg
    if not _UUID.match(instance):
        raise ApiError(400, "BAD_REQUEST", "instance must be a lowercase uuid")
    if timeout is None:
        timeout = cfg.poll_default_timeout_s
    if not timeout >= 0:  # also rejects NaN
        raise ApiError(400, "BAD_REQUEST", "timeout must be >= 0")
    timeout = min(timeout, cfg.poll_max_timeout_s)
    after = max(0, after)
    deadline = time.monotonic() + timeout
    observer_after: int | None = None
    while True:
        waiter = ctx.hub.current()  # taken before the query: no lost wake-up

        def query(observer_after=observer_after):  # noqa: ANN202
            with ctx.store.tx() as conn:
                lease = events.touch(conn, cfg, instance, role, ctx.now())
                if lease == "observer":
                    if observer_after is None:
                        observer_after = events.observer_start(conn, after)
                    return events.fetch(conn, cfg, lease, observer_after, ctx.now()), observer_after
                return events.fetch(conn, cfg, lease, after, ctx.now()), observer_after

        # review N5: BEGIN IMMEDIATE + full fsync off the event loop
        batch, observer_after = await asyncio.to_thread(query)
        remaining = deadline - time.monotonic()
        if batch.events or remaining <= 0:
            break
        try:
            await asyncio.wait_for(waiter.wait(), remaining)
        except TimeoutError:
            pass
    return {"events": batch.events, "lease": batch.lease, "cursor": batch.cursor}


@router.post("/events/{seq}/ack")
async def post_ack(request: Request, seq: int) -> dict:
    ctx = _ctx(request)
    raw = await request.body()
    if len(raw) > ctx.cfg.max_readback_bytes:
        raise ApiError(413, "TOO_LARGE", f"ack body over {ctx.cfg.max_readback_bytes} bytes")
    try:
        body = json.loads(raw)
    except (ValueError, UnicodeDecodeError) as e:
        raise ApiError(400, "BAD_REQUEST", f"ack is not JSON: {e}") from e
    problems = contracts.errors("ack", body)
    if problems:
        raise ApiError(400, "BAD_REQUEST", "ack/1 invalid: " + "; ".join(problems)[:400])

    def run() -> events.AckOutcome:
        with ctx.store.tx() as conn:
            return events.ack(conn, ctx.cfg, seq, body, ctx.now())

    out = await asyncio.to_thread(run)
    if out.state_changed:
        ctx.hub.notify()
    if out.alert:
        ctx.raise_alert(**out.alert)
    return {"seq": seq, "capture_id": out.capture_id, "status": out.status}
