"""``GET /label`` (the labeling page) and ``GET /v1/label/queue`` (its work list), F17.

The page is static (no build step, no CDN, R7): ``web/label.html`` + ES modules, served with a strict CSP and
``frame-ancestors 'none'``. Static files come from a fixed table, never from a path in the URL.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Query, Request
from fastapi.responses import Response

from .. import reviews as rv
from .. import web
from ..app import ApiError, AppContext
from ..scoring.keys import parse_key

router = APIRouter()

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MAX_LIMIT = 200


def _ctx(request: Request) -> AppContext:
    return request.app.state.ctx


# ------------------------------------------------------------------------------------------- page


@router.get("/label")
def label_page() -> Response:
    return Response(
        web.read_static("label.html"), media_type="text/html; charset=utf-8", headers=web.SECURITY_HEADERS
    )


@router.get("/label/{name}")
def label_asset(name: str) -> Response:
    if name not in web.STATIC:
        raise ApiError(404, "NOT_FOUND", "no such file")
    return Response(web.read_static(name), media_type=web.STATIC[name], headers=web.SECURITY_HEADERS)


# ------------------------------------------------------------------------------------------ queue


def _encode_cursor(key: tuple) -> str:
    return base64.urlsafe_b64encode(json.dumps(list(key)).encode()).decode().rstrip("=")


def _decode_cursor(text: str) -> tuple:
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
        key = json.loads(raw)
        if (
            not isinstance(key, list)
            or len(key) != 5
            or not all(isinstance(v, int | float) and not isinstance(v, bool) for v in key[:4])
            or not isinstance(key[4], str)
        ):
            raise ValueError("shape")
        return tuple(key)
    except (ValueError, binascii.Error, UnicodeDecodeError) as e:
        raise ApiError(400, "BAD_REQUEST", "invalid cursor") from e


def _prefill(meta: dict) -> dict[str, Any] | None:
    s = meta.get("samplette") or {}
    tempo = s.get("tempo")
    if isinstance(tempo, bool) or not isinstance(tempo, int | float) or not 20 <= tempo <= 400:
        tempo = None
    k = parse_key(s.get("key")) if isinstance(s.get("key"), str) else None
    if tempo is None and k is None:
        return None
    return {"source": "samplette", "tempo": tempo, "key": k.name if k else None}


def _item(row, group: int) -> dict[str, Any]:  # noqa: ANN001
    result = json.loads(row["result"])
    meta = json.loads(row["meta"])
    bpm, key = result.get("bpm") or {}, result.get("key") or {}
    sig = result.get("signals") or {}
    cid = row["capture_id"]
    clip = Path(row["dir"]) / "clip.wav"
    s = meta.get("samplette") or {}
    return {
        "capture_id": cid,
        "group": rv.GROUP_NAMES[group],
        "state": row["state"],
        "level": result.get("level"),
        "needs_review": bool(row["needs_review"]),
        "audit": bool(row["audit"]),
        "calibrating": bool(result.get("calibrating")),
        "display": {
            "track_name": (result.get("display") or {}).get("track_name"),
            "clip_name": (result.get("display") or {}).get("clip_name"),
        },
        "title": s.get("title"),
        "artist": s.get("artist"),
        "levels": {d: (result.get(d) or {}).get("level") for d in rv.DIMS},
        "reasons": {d: list((result.get(d) or {}).get("reasons") or []) for d in rv.DIMS},
        "bpm": {
            "value": bpm.get("value"),
            "warp_bpm": bpm.get("warp_bpm"),
            "candidates": list(bpm.get("candidates") or []),
        },
        "key": {"value": key.get("value"), "candidates": list(key.get("candidates") or [])},
        "downbeat": {
            "anchor_s": rv.anchor_s(result),
            "beats_per_bar": (sig.get("downbeat") or {}).get("beats_per_bar") or 4,
        },
        "prefill": _prefill(meta),
        "audio": {"url": f"/v1/captures/{cid}/audio/clip", "available": clip.is_file()},
        "clip_len_s": row["clip_len_s"],
    }


def build_queue(
    ctx: AppContext, *, limit: int = 50, cursor: str | None = None, capture_id: str | None = None
) -> dict[str, Any]:
    after = _decode_cursor(cursor) if cursor else None
    with ctx.store.read() as conn:
        rows = conn.execute(
            "SELECT capture_id, state, level, needs_review, audit, created_at,"
            " result IS NOT NULL AS has_result FROM captures"
        ).fetchall()
        labelled: dict[str, list[dict]] = {}
        for cid, body in conn.execute("SELECT capture_id, body FROM reviews WHERE capture_id IS NOT NULL"):
            labelled.setdefault(cid, []).append(json.loads(body))
        keyed = []
        for r in rows:
            k = rv.queue_key(r, bool(rv.answered(labelled.get(r["capture_id"], []))))
            if k is not None:
                keyed.append((k, r["capture_id"]))
        keyed.sort()
        total = len(keyed)
        counts = {name: 0 for name in rv.GROUP_NAMES}
        for k, _ in keyed:
            counts[rv.GROUP_NAMES[k[0]]] += 1
        focus: dict[str, Any] | None = None
        page: list[tuple[tuple, str]] = []
        if capture_id is not None and after is None:
            hit = next(((k, c) for k, c in keyed if c == capture_id), None)
            if hit is not None:
                page.append(hit)
                focus = {"capture_id": capture_id, "queued": True}
            elif (
                _UUID.match(capture_id)
                and conn.execute(
                    "SELECT 1 FROM captures WHERE capture_id=? AND result IS NOT NULL", (capture_id,)
                ).fetchone()
            ):
                # already labelled: shown first anyway so the popup link can relabel it
                page.append(((rv.GROUP_UNLABELLED, 0, 0, 0.0, capture_id), capture_id))
                focus = {"capture_id": capture_id, "queued": False}
            else:
                focus = {"error": "NOT_FOUND"}
        rest = [(k, c) for k, c in keyed if (after is None or k > after) and (not page or c != page[0][1])]
        page += rest[: max(0, limit - len(page))]
        more = len(rest) > limit - (1 if focus and "capture_id" in focus else 0)
        items = []
        for k, cid in page:
            row = conn.execute("SELECT * FROM captures WHERE capture_id=?", (cid,)).fetchone()
            items.append(_item(row, k[0]))
    tail = [k for k, c in page if not focus or c != focus.get("capture_id")]
    next_cursor = _encode_cursor(tail[-1]) if more and tail else None
    out: dict[str, Any] = {"items": items, "next_cursor": next_cursor, "total": total, "counts": counts}
    if focus is not None:
        out["focus"] = focus
    return out


@router.get("/v1/label/queue")
def label_queue(
    request: Request,
    limit: int = Query(50),
    cursor: str | None = Query(None, max_length=512),
    capture_id: str | None = Query(None, max_length=64),
) -> dict:
    if not 1 <= limit <= MAX_LIMIT:
        raise ApiError(400, "BAD_REQUEST", f"limit must be in 1..{MAX_LIMIT}")
    return build_queue(_ctx(request), limit=limit, cursor=cursor, capture_id=capture_id)
