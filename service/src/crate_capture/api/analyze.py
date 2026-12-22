"""``POST /v1/analyze`` (spec §3.1, R5; wave 3 rulings F12 A6-A12): analyse an existing Live clip file.

Request ``analyze-request/1`` ``{request_id, path, region?}``; response ``result/1`` plus ``request_id``.
Read-only: never writes next to the user's file, never touches the library or the captures table (A12).
Errors (``error.v1``): 400 ``BAD_REQUEST`` / ``NOT_ABSOLUTE``, 404 ``FILE_NOT_FOUND``,
415 ``UNSUPPORTED_AUDIO`` (WAV, AIFF and FLAC only, A6), 503 ``NOT_READY`` (models unavailable),
504 ``ANALYSIS_TIMEOUT`` (60 s; a capture job already running is not preempted, A11).
A file the child cannot analyse gives 200 with a red ``ANALYZER_UNAVAILABLE`` result (m5).
"""

from __future__ import annotations

import os
import stat

import soundfile as sf
from fastapi import APIRouter, Body, Request

from .. import contracts
from ..app import ApiError, AppContext
from ..audio.io import LOSSLESS
from ..pipeline import AnalyzeError

router = APIRouter(prefix="/v1")


def _ctx(request: Request) -> AppContext:
    return request.app.state.ctx


def validate_request(body: object) -> tuple[str, os.stat_result, dict | None, float]:
    """Checks that need no decode. Returns (realpath, stat, region, duration_s). Raises ApiError."""
    if not isinstance(body, dict):
        raise ApiError(400, "BAD_REQUEST", "body must be an analyze-request/1 object")
    path = body.get("path")
    if isinstance(path, str):
        if "\x00" in path:
            raise ApiError(400, "BAD_REQUEST", "path contains a NUL byte")
        if not path.startswith("/") or ".." in path.split("/"):
            raise ApiError(400, "NOT_ABSOLUTE", "path must be an absolute path without '..'")
    problems = contracts.errors("analyze-request", body)
    if problems:
        raise ApiError(400, "BAD_REQUEST", "analyze-request/1 invalid: " + "; ".join(problems)[:400])
    real = os.path.realpath(path)
    name = os.path.basename(real)
    try:
        st = os.stat(real)
    except FileNotFoundError:
        raise ApiError(404, "FILE_NOT_FOUND", f"no such file: {name}") from None
    except OSError:
        raise ApiError(415, "UNSUPPORTED_AUDIO", f"cannot read {name}") from None
    if not stat.S_ISREG(st.st_mode):
        raise ApiError(415, "UNSUPPORTED_AUDIO", f"{name} is not an audio file")
    try:
        info = sf.info(real)
    except Exception:  # never echo libsndfile's text: it can quote bytes of the file
        raise ApiError(415, "UNSUPPORTED_AUDIO", f"cannot analyze {name}: only WAV, AIFF and FLAC") from None
    if info.format not in (LOSSLESS or ()):
        raise ApiError(415, "UNSUPPORTED_AUDIO", f"cannot analyze {info.format} yet: only WAV, AIFF and FLAC")
    if info.frames <= 0 or info.samplerate <= 0:
        raise ApiError(415, "UNSUPPORTED_AUDIO", f"{name} has no audio")
    duration = info.frames / info.samplerate
    region = body.get("region")
    if region is not None:
        a, b = float(region["start_s"]), float(region["end_s"])
        if not (0 <= a < b <= duration + 1e-6):
            raise ApiError(
                400, "BAD_REQUEST", f"region [{a}, {b}] must satisfy 0 <= start < end <= {duration:.3f}"
            )
        region = {"start_s": a, "end_s": min(b, duration)}
    return real, st, region, duration


@router.post("/analyze")
def analyze(request: Request, body: object = Body(None)) -> dict:
    ctx = _ctx(request)
    real, st, region, _ = validate_request(body)
    run = getattr(ctx.pipeline, "analyze", None)
    if run is None:
        raise ApiError(503, "NOT_READY", f"pipeline {ctx.pipeline.name!r} cannot analyze files", True)
    try:
        result = run(real, st, region)
    except AnalyzeError as e:
        raise ApiError(e.status, e.code, e.message, e.retryable) from None
    return result | {"request_id": body["request_id"]}  # type: ignore[index]
