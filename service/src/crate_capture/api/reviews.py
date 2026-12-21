"""``POST /v1/reviews`` (spec §3.1, F17). Rules live in ``crate_capture.reviews``."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .. import events
from .. import reviews as rv
from ..app import ApiError, AppContext
from ..logging import get_logger
from ..store import captures as cap

router = APIRouter(prefix="/v1")
log = get_logger("api.reviews")

_HAS_RESULT_STATES = frozenset({"delivering", "inserted", "inboxed", "dismissed", "insert_failed"})


def _ctx(request: Request) -> AppContext:
    return request.app.state.ctx


def _capture_for_path(conn, path: str):  # noqa: ANN001, ANN202
    """A path-only review (Apply in Live) of a capture's own ``clip.wav`` belongs to that capture (D1)."""
    real = os.path.realpath(path)
    for row in conn.execute("SELECT * FROM captures WHERE result IS NOT NULL"):
        clip = Path(row["dir"]) / "clip.wav"
        if str(clip) == path or os.path.realpath(clip) == real:
            return row
    return None


def _store(ctx: AppContext, body: dict[str, Any]) -> tuple[int, dict[str, Any], dict | None]:
    """One transaction. Returns (status, response, alert) where alert describes a new wrong-green."""
    now = ctx.now()
    note = None
    with ctx.store.tx() as conn:
        old = conn.execute("SELECT body FROM reviews WHERE review_id=?", (body["review_id"],)).fetchone()
        if old is not None:
            if rv.canonical(json.loads(old[0])) != rv.canonical(body):
                raise ApiError(409, "REVIEW_CONFLICT", "review_id already stored with a different body")
            return 201, {"review_id": body["review_id"], "duplicate": True}, None
        row = None
        if body["capture_id"] is not None:
            row = cap.get_row(conn, body["capture_id"])
            if row is None:
                raise ApiError(404, "NOT_FOUND", f"no capture {body['capture_id']}")
            if body["path"] is not None:
                note = "capture_id given: path ignored"
        elif body["path"] is not None:
            row = _capture_for_path(conn, body["path"])
            if row is not None:
                note = f"path is the clip of capture {row['capture_id']}"
        shown = None
        if row is not None:
            if row["state"] not in _HAS_RESULT_STATES or not row["result"]:
                raise ApiError(409, "BAD_STATE", f"capture is {row['state']}: no result to review yet")
            result = json.loads(row["result"])
            shown = rv.shown(result, row["result_ref"])
            if body["source"] == "audit" and shown["level"] != "green":
                raise ApiError(409, "BAD_STATE", "an audit reviews a green result")
            rv.check_consistent(body, shown)
        cid = row["capture_id"] if row is not None else None
        # S2/B3: a re-send is a duplicate only of the LATEST review of this capture (or path), with the same
        # answer AND the same shown result. double -> correct -> double stores the third one (latest wins in
        # export), and an answer given after a re-analysis is stored with the new _shown.
        if cid is not None:
            last = conn.execute(
                "SELECT review_id, body FROM reviews WHERE capture_id=?"
                " ORDER BY created_at DESC, rowid DESC LIMIT 1",
                (cid,),
            ).fetchone()
        else:
            last = conn.execute(
                "SELECT review_id, body FROM reviews WHERE capture_id IS NULL AND path=?"
                " ORDER BY created_at DESC, rowid DESC LIMIT 1",
                (body["path"],),
            ).fetchone()
        if last is not None:
            prev = json.loads(last[1])
            if rv.content_key(prev) == rv.content_key(body) and prev.get("_shown") == shown:
                resp = {"review_id": last[0], "duplicate": True}
                return 201, ({**resp, "capture_id": cid} if cid else resp), None
        stored = {**body, "_shown": shown}
        alert = None
        if cid is not None:
            prior = [
                json.loads(b) for (b,) in conn.execute("SELECT body FROM reviews WHERE capture_id=?", (cid,))
            ]
            if rv.is_wrong_green(body, shown) and not any(
                rv.is_wrong_green(p, p.get("_shown")) for p in prior
            ):
                alert = {"capture_id": cid, "result": json.loads(row["result"]), "source": body["source"]}
        conn.execute(
            "INSERT INTO reviews(review_id, capture_id, path, source, body, created_at) VALUES (?,?,?,?,?,?)",
            (
                body["review_id"],
                cid,
                body["path"],
                body["source"],
                json.dumps(stored, ensure_ascii=False, sort_keys=True),
                now,
            ),
        )
        if cid is not None:
            done = rv.answered([*prior, body])
            nr_clear, audit_clear = rv.clears(shown, done)
            cols = {}
            if row["needs_review"] and nr_clear:
                cols["needs_review"] = False
            if row["audit"] and audit_clear:
                cols["audit"] = False
            if cols:
                cap.update(conn, cid, now=now, **cols)
            events.append_review_changed(conn, cid, now)
    resp: dict[str, Any] = {"review_id": body["review_id"]}
    if cid is not None:
        resp["capture_id"] = cid
    if note:
        resp["note"] = note
    return 201, resp, alert


def _alert(ctx: AppContext, alert: dict) -> None:
    cid, result = alert["capture_id"], alert["result"]
    name = (result.get("display") or {}).get("clip_name") or cid
    msg = f"a green result was wrong ({alert['source']} review): {name}. Do not trust green yet."
    log.error("wrong green", extra={"capture_id": cid, "source": alert["source"]})
    ctx.record_error(rv.WRONG_GREEN_CODE, msg, cid)
    ctx.raise_alert(
        capture_id=cid, level="red", reasons=[rv.WRONG_GREEN_CODE], title=f"Green was wrong: {name}"
    )


@router.post("/reviews", status_code=201)
async def post_review(request: Request):
    ctx = _ctx(request)
    ctype = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if ctype != "application/json":
        raise ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "POST /v1/reviews takes application/json only")
    length = request.headers.get("content-length")
    if length is not None and length.isdigit() and int(length) > rv.MAX_BODY_BYTES:
        raise ApiError(413, "TOO_LARGE", f"review body over {rv.MAX_BODY_BYTES} bytes")
    raw = b""
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > rv.MAX_BODY_BYTES:
            raise ApiError(413, "TOO_LARGE", f"review body over {rv.MAX_BODY_BYTES} bytes")
    try:
        body = rv.normalise(rv.parse_json(raw))
    except rv.ReviewError as e:
        raise ApiError(e.status, e.code, e.message) from e

    def run() -> tuple[int, dict, dict | None]:
        try:
            return _store(ctx, body)
        except rv.ReviewError as e:
            raise ApiError(e.status, e.code, e.message) from e

    status, resp, alert = await asyncio.to_thread(run)
    if not resp.get("duplicate"):
        ctx.hub.notify()
        log.info(
            "review stored", extra={"review_id": body["review_id"], "capture_id": resp.get("capture_id")}
        )
    if alert is not None:
        await asyncio.to_thread(_alert, ctx, alert)
    return JSONResponse(resp, status_code=status)
