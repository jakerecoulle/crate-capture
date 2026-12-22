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

# F14 C1: a parked observer re-checks this long after the holder's TTL ends (clock and rounding margin)
_EXPIRY_SLACK_S = 0.05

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
                now = ctx.now()
                lease = events.touch(conn, cfg, instance, role, now, may_take)
                h = events.holder(conn, cfg, now)
                # F14 C1: seconds until the current holder's lease expires (None: the lease is free now)
                expires_in = None if h is None else max(0.0, cfg.lease_timeout_s - h[1])
                if lease == "observer":
                    if observer_after is None:
                        observer_after = events.observer_start(conn, after)
                    return events.fetch(conn, cfg, lease, observer_after, now), observer_after, expires_in
                return events.fetch(conn, cfg, lease, after, now), observer_after, expires_in

        if started is not None and await request.is_disconnected():
            # F6b/F14 C1: a client that went away (crashed Node) must not renew the lease from a parked
            # poll, not even once more: checked BEFORE the query, so the TTL runs from the crash.
            break
        # review N5: BEGIN IMMEDIATE + full fsync off the event loop
        batch, observer_after, expires_in = await asyncio.to_thread(query)
        if started is None:
            started = batch.lease
        elif batch.lease != started:
            break  # F6b: lease changed mid-poll (takeover or release): tell the client now
        remaining = deadline - time.monotonic()
        if batch.events or remaining <= 0 or ctx.stopping:
            break
        if role == "observer" and expires_in is None:
            break  # F14 C1: the lease is free (released or expired): wake the observer so it takes over now
        wait = min(remaining, cfg.lease_renew_s)
        if batch.lease == "observer" and expires_in is not None:
            # F14 C1: wake just after the holder's TTL runs out, not at the next renew tick (crash path)
            wait = min(wait, expires_in + _EXPIRY_SLACK_S)
        try:
            # wake at least every lease_renew_s to renew the lease (TTL < poll timeout) or take a free one
            await asyncio.wait_for(waiter.wait(), wait)
        except TimeoutError:
            pass
    return {
        "events": batch.events,
        "lease": batch.lease,
        "cursor": batch.cursor,
        "ttl_s": cfg.lease_timeout_s,  # F14 C2: the lease TTL, so the device never hard-codes it
        "lease_free": expires_in is None,  # F14 C1: no live holder: an observer takes over now
    }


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
