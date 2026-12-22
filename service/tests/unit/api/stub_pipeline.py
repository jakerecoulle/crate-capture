"""F6 stub pipeline, kept as a TEST helper after F12 replaced it with ``crate_capture.pipeline``: the F6
API/event tests use it so they need no analysis child. Not used by the service.

Every capture becomes a red insert with no analysis: ``failure_result("ANALYZER_UNAVAILABLE")`` named
``?? BPM · ?? key !`` (T17 shape), ``warp.mode = none``, ``clip.wav`` = the exact user region.
Ingest reasons (``captures.ingest_reasons``, e.g. ``SILENT_CAPTURE`` from ``peak == 0``, ruling A8) are
decided at ingest by ``store.captures.ingest_reasons``; this stub only passes them on. F12 must do the same.

State machine (spec §3.4), the part F12 keeps:
received --(attempts += 1, committed first)--> analyzing --(result + insert event, ONE txn)--> delivering.
A failed attempt goes back to ``received``; a pick with ``attempts == 3`` goes to ``analysis_failed`` and
delivers a red ``ANALYSIS_FAILED`` result (+ event) in one transaction. Work runs on one thread, oldest first,
so events are appended in arrival order.
"""

from __future__ import annotations

import json
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING

from crate_capture import events
from crate_capture.config import fault
from crate_capture.library import AudioMismatch, UnsupportedAudio, wav_info
from crate_capture.logging import get_logger
from crate_capture.scoring import ScoreContext, TrackInfo, failure_result
from crate_capture.store import captures as cap

if TYPE_CHECKING:
    from crate_capture.app import AppContext

log = get_logger("pipeline_stub")

MAX_ATTEMPTS = 3
BUFFER_UNREADABLE = "BUFFER_UNREADABLE"


def track_info(meta: dict) -> TrackInfo:
    """Track naming input: Samplette fields, else the timeline track under the region start, else the time."""
    hhmm = None
    try:
        hhmm = (
            datetime.fromisoformat(meta["captured_at"].replace("Z", "+00:00")).astimezone().strftime("%H:%M")
        )
    except (KeyError, ValueError):
        pass
    s = meta.get("samplette") or {}
    if s.get("artist") or s.get("title"):
        return TrackInfo(
            artist=s.get("artist"), title=s.get("title"), youtube_id=s.get("youtube_id"), hhmm=hhmm
        )
    start = (meta.get("capture_health") or {}).get("buffer_start_frame", 0) + meta["region"]["in_frame"]
    current = None
    for t in sorted(meta.get("timeline") or [], key=lambda t: t["frame"]):
        if t.get("kind") == "track" and t["frame"] <= start:
            current = t
    if current:
        return TrackInfo(
            artist=current.get("artist"),
            title=current.get("title"),
            youtube_id=current.get("youtube_id"),
            hhmm=hhmm,
        )
    return TrackInfo(youtube_id=s.get("youtube_id"), hhmm=hhmm)


class StubPipeline:
    name = "stub"

    def __init__(self, retry_delay_s: float = 0.5):
        self._ctx: AppContext | None = None
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.retry_delay_s = retry_delay_s

    # --- Pipeline protocol ---

    def start(self, ctx: AppContext) -> None:
        self._ctx = ctx
        self._thread = threading.Thread(target=self._run, name="pipeline-stub", daemon=True)
        self._thread.start()
        self.kick()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=10)

    def kick(self) -> None:
        self._wake.set()

    def checks(self) -> dict[str, tuple[bool, str]]:
        alive = self._thread is not None and self._thread.is_alive()
        return {
            "models": (True, "stub pipeline: no models loaded, every capture is red ANALYZER_UNAVAILABLE"),
            "worker": (alive, "stub worker thread " + ("running" if alive else "not running")),
        }

    # --- worker ---

    def _run(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(timeout=1.0)
            self._wake.clear()
            while not self._stop.is_set():
                try:
                    if not self.process_next():
                        break
                except Exception as e:  # only the DB itself can get here; never let the worker die
                    log.exception("stub pipeline iteration failed")
                    assert self._ctx is not None
                    self._ctx.record_error("PIPELINE_ERROR", f"{type(e).__name__}: {e}")
                    time.sleep(self.retry_delay_s)

    def process_next(self) -> bool:
        """Process the oldest ``received`` capture. Returns False when there is none.

        Never blocks the queue (review B1): an unreadable ``buffer.wav`` finalises the capture at once as red
        ``BUFFER_UNREADABLE``; any other failure is retried and the 3rd failure finalises it as red
        ``ANALYSIS_FAILED``. Finalising never needs the audio."""
        ctx = self._ctx
        assert ctx is not None
        with ctx.store.read() as conn:
            row = conn.execute(
                "SELECT * FROM captures WHERE state='received' ORDER BY created_at, rowid LIMIT 1"
            ).fetchone()
        if row is None:
            return False
        cid = row["capture_id"]
        if row["attempts"] >= MAX_ATTEMPTS:
            self._finalize(dict(row), "ANALYSIS_FAILED", "received", "3 failed attempts")
            return True
        with ctx.store.tx() as conn:  # attempts committed before the work starts
            cap.transition(conn, cid, "received", "analyzing", now=ctx.now(), attempts=row["attempts"] + 1)
        fault("stub_analyzing")
        row = dict(row) | {"attempts": row["attempts"] + 1}
        buffer = Path(row["dir"]) / "buffer.wav"
        try:
            _wav_seconds(buffer)
        except (OSError, UnsupportedAudio, AudioMismatch) as e:
            log.error("buffer.wav unreadable", extra={"capture_id": cid, "error": str(e)})
            self._finalize(row, BUFFER_UNREADABLE, "analyzing", f"{type(e).__name__}: {e}")
            return True
        try:
            extra = tuple(json.loads(row.get("ingest_reasons") or "[]"))
            reason = extra[0] if extra else "ANALYZER_UNAVAILABLE"
            extra = (*extra[1:], "ANALYZER_UNAVAILABLE") if extra else ()
            result, ref, clip_len = self._prepare(row, reason, extra)
            with ctx.store.tx() as conn:
                self._commit(conn, cid, "analyzing", result, ref, clip_len)
            fault("after_event_append")
        except Exception as e:
            log.exception("stub analysis attempt failed", extra={"capture_id": cid})
            with ctx.store.tx() as conn:
                cap.record_error(conn, "ANALYSIS_ATTEMPT_FAILED", f"{type(e).__name__}: {e}", cid, ctx.now())
                if cap.get_state(conn, cid) == "analyzing":
                    cap.transition(conn, cid, "analyzing", "received", now=ctx.now())
            time.sleep(self.retry_delay_s)
            return True
        ctx.after_delivery(cid)
        return True

    def _prepare(self, row: dict, reason: str, extra: tuple[str, ...]) -> tuple[dict, str, float]:
        """File work outside any DB transaction: cut ``clip.wav``, build the red result, write
        ``analysis-<n>.json`` (one file per attempt)."""
        ctx = self._ctx
        assert ctx is not None
        meta = json.loads(row["meta"])
        cdir = Path(row["dir"])
        region = meta["region"]
        clip_len = ctx.cut_clip(
            cdir / "buffer.wav", region["in_frame"], region["out_frame"], cdir / "clip.wav"
        )
        sc = ScoreContext(
            clip_len_s=clip_len, capture_id=row["capture_id"], track=track_info(meta), system_reasons=extra
        )
        result = failure_result(reason, sc, ctx.thresholds)
        ref = f"analysis-{max(1, row['attempts'])}.json"
        ctx.library.write_json(cdir / ref, result, overwrite=True)
        return result, ref, clip_len

    def _finalize(self, row: dict, code: str, frm: str, why: str) -> None:
        """Red final result + insert event WITHOUT reading the audio (review B1). ``clip_len_s`` comes from
        an existing ``clip.wav`` or else from the meta region. A failed ``analysis-<n>.json`` write is logged
        and does not stop the commit."""
        ctx = self._ctx
        assert ctx is not None
        cid = row["capture_id"]
        meta = json.loads(row["meta"])
        cdir = Path(row["dir"])
        try:
            clip_len = _wav_seconds(cdir / "clip.wav")
        except Exception:
            region = meta["region"]
            clip_len = (region["out_frame"] - region["in_frame"]) / meta["audio"]["sample_rate"]
        reason = code  # ANALYSIS_FAILED or BUFFER_UNREADABLE: both red system reasons in F5's REASONS
        extra = tuple(r for r in json.loads(row.get("ingest_reasons") or "[]") if r != reason)
        sc = ScoreContext(clip_len_s=clip_len, capture_id=cid, track=track_info(meta), system_reasons=extra)
        result = failure_result(reason, sc, ctx.thresholds)
        ref = f"analysis-{max(1, row['attempts'])}.json"
        try:
            ctx.library.write_json(cdir / ref, result, overwrite=True)
        except Exception:
            log.exception(
                "could not write the analysis file; result kept in the DB", extra={"capture_id": cid}
            )
        with ctx.store.tx() as conn:
            if frm == "received":
                cap.transition(conn, cid, "received", "analysis_failed", now=ctx.now())
                frm = "analysis_failed"
            cap.record_error(conn, code, why, cid, ctx.now())
            self._commit(
                conn, cid, frm, result, ref, clip_len, last_error={"code": code, "message": why[:300]}
            )
        ctx.after_delivery(cid)

    def _commit(self, conn, cid: str, frm: str, result: dict, ref: str, clip_len: float, **cols) -> None:  # noqa: ANN001
        """Result + ``capture.insert`` in the caller's transaction (spec §3.4: ONE txn)."""
        ctx = self._ctx
        assert ctx is not None
        now = ctx.now()
        cap.transition(
            conn,
            cid,
            frm,
            "delivering",
            now=now,
            result_ref=ref,
            clip_len_s=clip_len,
            **cols,
            **cap.result_columns(result),
        )
        events.append_insert(conn, ctx.cfg, cid, events.payload_for(cap.get_row(conn, cid)), now)


def _wav_seconds(path: Path) -> float:
    with open(path, "rb") as f:
        info = wav_info(f, path.stat().st_size)
    return info.duration_s
