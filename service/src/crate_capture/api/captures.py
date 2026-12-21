"""Captures API (spec §3.1): ingest with persist-before-ack, reads, audio, redeliver, dismiss.

``POST /v1/captures`` streams the multipart body straight into ``<library>/.tmp`` (sha256 while writing, size
capped while streaming, never buffered in memory), then: meta checks -> sha check -> WAV header vs meta ->
fsync(file) -> rename -> fsync(dir) -> meta.json -> DB commit -> 202.
"""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from python_multipart.multipart import MultipartParser, parse_options_header

from .. import contracts, events
from ..app import ApiError, AppContext
from ..config import fault
from ..library import AudioMismatch, TooLarge, UnsupportedAudio, Upload
from ..logging import get_logger
from ..store import captures as cap

router = APIRouter(prefix="/v1")
log = get_logger("api.captures")

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_MULTIPART_SLACK = 64 * 1024


def _ctx(request: Request) -> AppContext:
    return request.app.state.ctx


# --- multipart streaming ---------------------------------------------------------------------------------


class _Parts:
    """Callbacks for python-multipart: ``meta`` is buffered (capped), ``audio`` streams into an Upload."""

    def __init__(self, ctx: AppContext):
        self.ctx = ctx
        self.meta: bytearray | None = None
        self.upload: Upload | None = None
        self.seen: set[str] = set()
        self._field = b""
        self._value = b""
        self._headers: dict[bytes, bytes] = {}
        self._target: str | None = None
        self.error: ApiError | None = None

    def callbacks(self) -> dict[str, Any]:
        return {
            "on_part_begin": self._begin,
            "on_header_field": lambda d, s, e: self._add("_field", d[s:e]),
            "on_header_value": lambda d, s, e: self._add("_value", d[s:e]),
            "on_header_end": self._header_end,
            "on_headers_finished": self._headers_done,
            "on_part_data": self._data,
        }

    def _add(self, attr: str, data: bytes) -> None:
        setattr(self, attr, getattr(self, attr) + data)

    def _begin(self) -> None:
        self._headers, self._target = {}, None

    def _header_end(self) -> None:
        self._headers[self._field.strip().lower()] = self._value.strip()
        self._field, self._value = b"", b""

    def _headers_done(self) -> None:
        _, params = parse_options_header(self._headers.get(b"content-disposition", b""))
        name = params.get(b"name", b"").decode("utf-8", "replace")
        if name in self.seen:
            raise ApiError(400, "BAD_REQUEST", f"duplicate part {name!r}")
        if name == "meta":
            self.meta = bytearray()
        elif name == "audio":
            self.upload = self.ctx.library.new_upload(self.ctx.cfg.max_audio_bytes)
        self.seen.add(name)
        self._target = name

    def _data(self, data: bytes, start: int, end: int) -> None:
        if self._target == "meta":
            assert self.meta is not None
            self.meta += data[start:end]
            if len(self.meta) > self.ctx.cfg.max_meta_bytes:
                raise ApiError(400, "INVALID_META", f"meta over {self.ctx.cfg.max_meta_bytes} bytes")
        elif self._target == "audio":
            assert self.upload is not None
            try:
                self.upload.write(data[start:end])
            except TooLarge as e:
                raise ApiError(413, "TOO_LARGE", str(e)) from e


async def _stream_parts(request: Request, ctx: AppContext) -> _Parts:
    ctype = request.headers.get("content-type", "")
    kind, params = parse_options_header(ctype)
    if kind != b"multipart/form-data" or b"boundary" not in params:
        raise ApiError(400, "BAD_REQUEST", "expected multipart/form-data with parts 'meta' and 'audio'")
    length = request.headers.get("content-length")
    limit = ctx.cfg.max_audio_bytes + ctx.cfg.max_meta_bytes + _MULTIPART_SLACK
    if length is not None and length.isdigit() and int(length) > limit:
        raise ApiError(
            413, "TOO_LARGE", f"body of {length} bytes exceeds the {ctx.cfg.max_audio_bytes} byte audio cap"
        )
    parts = _Parts(ctx)
    parser = MultipartParser(params[b"boundary"], parts.callbacks())
    try:
        async for chunk in request.stream():
            parser.write(chunk)
        parser.finalize()
    except ApiError:
        if parts.upload:
            parts.upload.discard()
        raise
    except Exception as e:
        if parts.upload:
            parts.upload.discard()
        raise ApiError(400, "BAD_REQUEST", f"malformed multipart body: {e}") from e
    return parts


# --- validation ------------------------------------------------------------------------------------------


def _check_meta(raw: bytes | bytearray | None) -> dict:
    if raw is None:
        raise ApiError(400, "INVALID_META", "missing 'meta' part")
    try:
        meta = json.loads(bytes(raw))
    except (ValueError, UnicodeDecodeError) as e:
        raise ApiError(400, "INVALID_META", f"meta is not JSON: {e}") from e
    if not isinstance(meta, dict):
        raise ApiError(400, "INVALID_META", "meta must be an object")
    found = list(contracts.validator("capture-meta").iter_errors(meta))
    if found:
        if all(list(e.absolute_path) == ["audio", "format"] for e in found):
            raise ApiError(
                415, "UNSUPPORTED_AUDIO", f"audio.format {meta['audio'].get('format')!r}: only pcm_s24le"
            )
        msgs = "; ".join(f"{e.json_path}: {e.message}" for e in found)
        raise ApiError(400, "INVALID_META", "capture-meta/1 invalid: " + msgs[:400])
    region, audio = meta["region"], meta["audio"]
    if region["in_frame"] >= region["out_frame"]:
        raise ApiError(400, "INVALID_META", "region.in_frame must be < region.out_frame")
    if region["out_frame"] > audio["frames"]:
        raise ApiError(400, "INVALID_META", "region.out_frame beyond audio.frames")
    if meta["capture_health"]["buffer_filled_s"] > audio["frames"] / audio["sample_rate"] + 1.0:
        raise ApiError(400, "INVALID_META", "capture_health.buffer_filled_s longer than the audio")
    return meta


def _check_audio(upload: Upload, meta: dict) -> None:
    audio = meta["audio"]
    if upload.sha256 != audio["sha256"]:
        raise ApiError(422, "AUDIO_MISMATCH", "sha256 of the audio part differs from meta.audio.sha256", True)
    try:
        info = upload.info()
    except UnsupportedAudio as e:
        raise ApiError(415, "UNSUPPORTED_AUDIO", str(e)) from e
    except AudioMismatch as e:
        raise ApiError(422, "AUDIO_MISMATCH", str(e), True) from e
    diffs = [
        f"{k}: header {h} != meta {m}"
        for k, h, m in (
            ("format", info.format, audio["format"]),
            ("sample_rate", info.sample_rate, audio["sample_rate"]),
            ("channels", info.channels, audio["channels"]),
            ("frames", info.frames, audio["frames"]),
        )
        if h != m
    ]
    if diffs:
        raise ApiError(422, "AUDIO_MISMATCH", "; ".join(diffs), True)


def _commit(ctx: AppContext, upload: Upload, meta: dict) -> tuple[int, dict]:
    """Runs in a worker thread. Serialised by ``ingest_lock`` so two uploads of one id cannot interleave."""
    cid, sha = meta["capture_id"], upload.sha256
    with ctx.ingest_lock:
        with ctx.store.read() as conn:
            row = cap.get_row(conn, cid)
        if row is not None:
            upload.discard()
            if row["sha256"] == sha:
                return 200, {"capture_id": cid, "state": row["state"], "duplicate": True}
            raise ApiError(409, "ID_CONFLICT", "capture_id already stored with different audio")
        cdir = ctx.library.capture_dir(cid, meta["captured_at"])
        try:
            upload.sync_and_close()
        except BaseException:
            upload.discard()
            raise
        try:
            ctx.library.place_buffer(upload, cdir)
            ctx.library.write_json(cdir / "meta.json", meta, overwrite=True)
            fault("after_rename")
            with ctx.store.tx() as conn:
                cap.insert_received(conn, capture_id=cid, sha256=sha, dir=str(cdir), meta=meta, now=ctx.now())
        except BaseException:
            upload.discard()
            ctx.library.remove_placed(cdir)
            raise
    log.info("capture persisted", extra={"capture_id": cid, "bytes": upload.size})
    return 202, {"capture_id": cid, "state": "received"}


@router.post("/captures")
async def post_capture(request: Request):
    ctx = _ctx(request)
    if not ctx.library.writable():
        raise ApiError(503, "NOT_READY", f"library {ctx.cfg.library_dir} is not writable", True)
    try:
        await asyncio.to_thread(ctx.store.ping)
    except Exception as e:
        raise ApiError(503, "NOT_READY", f"database unavailable: {e}", True) from e
    if ctx.library.free_bytes() < ctx.cfg.disk_min_bytes:
        raise ApiError(507, "DISK_LOW", f"less than {ctx.cfg.disk_min_bytes / 1e9:.1f} GB free", True)
    parts = await _stream_parts(request, ctx)
    upload = parts.upload
    try:
        meta = _check_meta(parts.meta)
        if upload is None:
            raise ApiError(400, "BAD_REQUEST", "missing 'audio' part")
        _check_audio(upload, meta)
    except BaseException:
        if upload:
            upload.discard()
        raise
    try:
        status, body = await asyncio.to_thread(_commit, ctx, upload, meta)
    except ApiError:
        raise
    except Exception as e:
        log.exception("ingest failed", extra={"capture_id": meta["capture_id"]})
        ctx.record_error("INGEST_FAILED", f"{type(e).__name__}: {e}", meta["capture_id"])
        raise ApiError(500, "INTERNAL", f"could not persist the capture: {type(e).__name__}", True) from e
    fault("after_commit")
    if status == 202:
        ctx.pipeline.kick()
    return JSONResponse(body, status_code=status)


# --- reads -----------------------------------------------------------------------------------------------


def _row_or_404(ctx: AppContext, capture_id: str):  # noqa: ANN202
    if not _UUID.match(capture_id):
        raise ApiError(404, "NOT_FOUND", "no such capture")
    with ctx.store.read() as conn:
        row = cap.get_row(conn, capture_id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", f"no capture {capture_id}")
    return row


@router.get("/captures/{capture_id}")
def get_capture(request: Request, capture_id: str) -> dict:
    return cap.serialize(_row_or_404(_ctx(request), capture_id))


@router.get("/captures")
def list_captures(
    request: Request,
    needs_review: bool | None = None,
    state: str | None = None,
    limit: int = Query(50),
) -> dict:
    ctx = _ctx(request)
    if limit < 1:
        raise ApiError(400, "BAD_REQUEST", "limit must be >= 1")
    limit = min(limit, 500)
    where, args = [], []
    if state is not None:
        if state not in cap.STATES:
            raise ApiError(400, "BAD_REQUEST", f"unknown state {state!r}")
        where.append("state=?")
        args.append(state)
    if needs_review is not None:
        where.append("needs_review=?" + (" AND level IN ('red','yellow')" if needs_review else ""))
        args.append(int(needs_review))
    sql = "SELECT * FROM captures" + (" WHERE " + " AND ".join(where) if where else "")
    sql += " ORDER BY created_at, rowid LIMIT ?"
    with ctx.store.read() as conn:
        rows = conn.execute(sql, (*args, limit)).fetchall()
    return {"captures": [cap.serialize(r) for r in rows]}


@router.get("/captures/{capture_id}/audio/{kind}")
def get_audio(request: Request, capture_id: str, kind: str):
    if kind not in ("clip", "buffer"):
        raise ApiError(404, "NOT_FOUND", "audio kind is clip or buffer")
    row = _row_or_404(_ctx(request), capture_id)
    path = Path(row["dir"]) / f"{kind}.wav"
    if not path.is_file():
        raise ApiError(404, "NOT_FOUND", f"no {kind}.wav yet")
    return FileResponse(path, media_type="audio/wav")


# --- redeliver, dismiss ----------------------------------------------------------------------------------


@router.post("/captures/{capture_id}/redeliver", status_code=202)
async def redeliver(request: Request, capture_id: str) -> dict:
    ctx = _ctx(request)
    raw = await request.body()
    force = False
    if raw.strip():
        try:
            body = json.loads(raw)
        except ValueError as e:
            raise ApiError(400, "BAD_REQUEST", f"body is not JSON: {e}") from e
        if not isinstance(body, dict) or not isinstance(body.get("force", False), bool):
            raise ApiError(400, "BAD_REQUEST", "body is {force: bool}")
        force = body.get("force", False)
    _row_or_404(ctx, capture_id)

    def run() -> int:
        with ctx.store.tx() as conn:
            return events.redeliver(conn, ctx.cfg, capture_id, force, ctx.now())

    seq = await asyncio.to_thread(run)
    ctx.hub.notify()
    return {"seq": seq}


@router.post("/captures/{capture_id}/dismiss")
def dismiss(request: Request, capture_id: str) -> dict:
    ctx = _ctx(request)
    row = _row_or_404(ctx, capture_id)
    if row["state"] != "inboxed":
        raise ApiError(409, "BAD_STATE", f"only an inboxed capture can be dismissed (state {row['state']})")
    with ctx.store.tx() as conn:
        cap.transition(conn, capture_id, "inboxed", "dismissed", now=ctx.now())
        row = cap.get_row(conn, capture_id)
    return cap.serialize(row)
