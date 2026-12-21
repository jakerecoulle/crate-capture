"""Stub pipeline (F6). F12 deletes this module and plugs ``pipeline.py`` into ``create_app(pipeline=...)``.

Every capture becomes a red insert with no analysis: ``failure_result("ANALYZER_UNAVAILABLE")`` named
``?? BPM · ?? key !`` (T17 shape), ``warp.mode = none``, ``clip.wav`` = the exact user region.
``capture_health.peak == 0`` gives ``SILENT_CAPTURE`` instead (ruling A8), still red.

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

from . import events
from .config import fault
from .logging import get_logger
from .scoring import ScoreContext, TrackInfo, failure_result
from .store import captures as cap

if TYPE_CHECKING:
    from .app import AppContext

log = get_logger("pipeline_stub")

MAX_ATTEMPTS = 3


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
                except Exception:  # never let the worker die; the capture is retried / failed
                    log.exception("stub pipeline iteration failed")
                    time.sleep(self.retry_delay_s)

    def process_next(self) -> bool:
        """Process the oldest ``received`` capture. Returns False when there is none."""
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
            result, ref, clip_len = self._prepare(row, "ANALYSIS_FAILED", (), cut=False)
            with ctx.store.tx() as conn:
                cap.transition(conn, cid, "received", "analysis_failed", now=ctx.now())
                self._commit(conn, cid, "analysis_failed", result, ref, clip_len)
            ctx.after_delivery(cid)
            return True
        with ctx.store.tx() as conn:  # attempts committed before the work starts
            cap.transition(conn, cid, "received", "analyzing", now=ctx.now(), attempts=row["attempts"] + 1)
        fault("stub_analyzing")
        row = dict(row) | {"attempts": row["attempts"] + 1}
        try:
            meta = json.loads(row["meta"])
            peak = (meta.get("capture_health") or {}).get("peak")
            if peak == 0:
                reason, extra = "SILENT_CAPTURE", ("ANALYZER_UNAVAILABLE",)
            else:
                reason, extra = "ANALYZER_UNAVAILABLE", ()
            result, ref, clip_len = self._prepare(row, reason, extra, cut=True)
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

    def _prepare(self, row, reason: str, extra: tuple[str, ...], *, cut: bool) -> tuple[dict, str, float]:  # noqa: ANN001
        """File work outside any DB transaction: cut ``clip.wav``, build the red result, write
        ``analysis-<n>.json`` (one file per attempt)."""
        ctx = self._ctx
        assert ctx is not None
        cid = row["capture_id"]
        meta = json.loads(row["meta"])
        cdir = Path(row["dir"])
        if cut:
            region = meta["region"]
            clip_len = ctx.cut_clip(
                cdir / "buffer.wav", region["in_frame"], region["out_frame"], cdir / "clip.wav"
            )
        elif (cdir / "clip.wav").exists():
            clip_len = _wav_seconds(cdir / "clip.wav")
        else:
            clip_len = _wav_seconds(cdir / "buffer.wav")
        sc = ScoreContext(clip_len_s=clip_len, capture_id=cid, track=track_info(meta), system_reasons=extra)
        result = failure_result(reason, sc, ctx.thresholds)
        ref = f"analysis-{max(1, row['attempts'])}.json"
        ctx.library.write_json(cdir / ref, result, overwrite=True)
        return result, ref, clip_len

    def _commit(self, conn, cid: str, frm: str, result: dict, ref: str, clip_len: float) -> None:  # noqa: ANN001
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
            **cap.result_columns(result),
        )
        events.append_insert(conn, ctx.cfg, cid, events.payload_for(cap.get_row(conn, cid)), now)


def _wav_seconds(path: Path) -> float:
    from .library import wav_info

    with open(path, "rb") as f:
        info = wav_info(f, path.stat().st_size)
    return info.duration_s
