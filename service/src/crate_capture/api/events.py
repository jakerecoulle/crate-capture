"""``GET /v1/events`` (long-poll), ``POST /v1/events/{seq}/ack`` (§3.3), ``POST /v1/lease/release`` (F6b)."""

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
    started: str | None = None  # the lease this poll got on its first query
    while True:
        waiter = ctx.hub.current()  # taken before the query: no lost wake-up
        # F6b: a poll that started as holder only renews; if a release took the lease from under it, it
        # returns as observer and does not grab the lease back from the instance replacing it.
        may_take = started != "inserter"

        def query(observer_after=observer_after, may_take=may_take):  # noqa: ANN202
            with ctx.store.tx() as conn:
                lease = events.touch(conn, cfg, instance, role, ctx.now(), may_take)
                if lease == "observer":
                    if observer_after is None:
                        observer_after = events.observer_start(conn, after)
                    return events.fetch(conn, cfg, lease, observer_after, ctx.now()), observer_after
                return events.fetch(conn, cfg, lease, after, ctx.now()), observer_after

        # review N5: BEGIN IMMEDIATE + full fsync off the event loop
        batch, observer_after = await asyncio.to_thread(query)
        if started is None:
            started = batch.lease
        elif batch.lease != started:
            break  # F6b: lease changed mid-poll (takeover or release): tell the client now
        remaining = deadline - time.monotonic()
        if batch.events or remaining <= 0 or ctx.stopping:
            break
        # F6b: a client that went away (crashed Node) must not keep renewing the lease from a parked poll
        if await request.is_disconnected():
            break
        try:
            # wake at least every lease_renew_s to renew the lease (TTL < poll timeout) or take a free one
            await asyncio.wait_for(waiter.wait(), min(remaining, cfg.lease_renew_s))
        except TimeoutError:
            pass
    return {"events": batch.events, "lease": batch.lease, "cursor": batch.cursor}


@router.post("/lease/release")
async def post_release(request: Request) -> dict:
    """F6b: the lease holder gives the lease up on clean shutdown; the next inserter poll takes it."""
    ctx = _ctx(request)
    # wave-3 A2 house rule: state-changing POSTs need a JSON content type (no cross-site simple request)
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise ApiError(400, "BAD_REQUEST", "content-type must be application/json")
    raw = await request.body()
    if len(raw) > ctx.cfg.max_readback_bytes:
        raise ApiError(413, "TOO_LARGE", f"body over {ctx.cfg.max_readback_bytes} bytes")
    try:
        body = json.loads(raw)
    except (ValueError, UnicodeDecodeError) as e:
        raise ApiError(400, "BAD_REQUEST", f"body is not JSON: {e}") from e
    instance = body.get("instance") if isinstance(body, dict) else None
    if not isinstance(instance, str) or not _UUID.match(instance):
        raise ApiError(400, "BAD_REQUEST", 'body must be {"instance": <lowercase uuid>}')

    def run() -> bool:
        with ctx.store.tx() as conn:
            return events.release(conn, instance)

    released = await asyncio.to_thread(run)
    if released:
        ctx.hub.notify()  # parked inserter polls take the lease now, not at their next renew tick
    return {"released": released, "instance": instance}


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
