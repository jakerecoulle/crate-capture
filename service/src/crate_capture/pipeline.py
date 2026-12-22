"""The analysis pipeline (F12): replaces F6's stub. Spec §3.4, §4; wave 3 rulings F12 A1-A15.

One worker thread owns one spawned child (``worker/``). The child cuts ``clip.wav`` and measures
``signals/1``; this process validates and scores them with the live thresholds (A1), then commits the result
and its insert event in ONE transaction. Every finalisation calls ``ctx.after_delivery`` (A2).

State machine (§3.4): received --(attempts += 1, committed first)--> analyzing --(result + event, one txn)-->
delivering. A failed attempt (crash, 120 s timeout, garbage, rejected result, model boot failure) goes back to
``received``; a pick with ``attempts == 3`` finalises red: ``ANALYZER_UNAVAILABLE`` if the models never
loaded (A4; re-analysis after a model fix is a follow-up: redeliver re-sends), else ``ANALYSIS_FAILED``. An
unreadable buffer finalises at once, red ``BUFFER_UNREADABLE``.

``CRATE_FAULT`` points (F19): ``analyzing`` (was ``stub_analyzing``), ``after_result`` (result computed, not
committed), ``after_event_append`` (committed) (A13).

``POST /v1/analyze`` jobs (``analyze()``) go ahead of queued captures, never preempting a running one (A11).
"""

from __future__ import annotations

import collections
import dataclasses
import hashlib
import json
import os
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING

from . import __version__, contracts, events
from .audio.segment import SEGMENTER_VERSION
from .config import fault
from .logging import get_logger
from .scoring import ScoreContext, SignalsError, TrackInfo, failure_result, score
from .scoring.rules import CALLER_SYSTEM_REASONS
from .store import captures as cap
from .worker.proc import ChildBootError, ChildError, ChildProcess

if TYPE_CHECKING:
    from .app import AppContext

log = get_logger("pipeline")

MAX_ATTEMPTS = 3
DEFAULT_MODELS = "crate_capture.estimators.signals:load_models"
MODELS_ENV = "CRATE_ANALYZER_MODELS"
"""``module:factory`` for the child's models; F19 and the bench use ``crate_capture.worker.fakes:clicks``."""
ARGS_ENV = "CRATE_ANALYZER_ARGS"
SKIP_PRIMARY = ("SILENT_CAPTURE", "SILENT_INPUT", "CLIP_TOO_SHORT")
"""Red reason that names a skipped analysis, most specific first (keeps SILENT_INPUT: F7 C2)."""
STAMP_KEYS = ("beat_this", "skey", "essentia")


class AnalyzeError(Exception):
    """``/analyze`` failure rendered as ``error.v1``."""

    def __init__(self, status: int, code: str, message: str, retryable: bool = False):
        super().__init__(message)
        self.status, self.code, self.message, self.retryable = status, code, message, retryable


@dataclasses.dataclass
class _AnalyzeJob:
    path: str
    region: dict | None
    deadline: float
    done: threading.Event = dataclasses.field(default_factory=threading.Event)
    result: dict | None = None
    error: AnalyzeError | None = None
    cacheable: bool = False
    cancelled: bool = False


def track_for(meta: dict, run_track: dict | None) -> tuple[TrackInfo, list[str]]:
    """Track naming (A15). The timeline entry under the analysed run wins when its youtube id differs from
    Samplette's; Samplette's artist/title are used only when the ids agree. A Samplette name that cannot be
    confirmed is not used and adds yellow ``META_INCOMPLETE``; so does a result with no usable name at all
    (neither a timeline entry nor confirmed Samplette fields give a title or artist: "neither reliable").
    Never raises a level above yellow."""
    hhmm = None
    try:
        hhmm = (
            datetime.fromisoformat(meta["captured_at"].replace("Z", "+00:00")).astimezone().strftime("%H:%M")
        )
    except (KeyError, ValueError, AttributeError):
        pass
    s = meta.get("samplette") or {}
    t = run_track or {}
    sid, rid = s.get("youtube_id"), t.get("youtube_id")
    if sid and rid and sid == rid:
        info = TrackInfo(
            artist=s.get("artist") or t.get("artist"),
            title=s.get("title") or t.get("title"),
            youtube_id=rid,
            hhmm=hhmm,
            confirmed=True,
        )
        unconfirmed = False
    else:
        info = TrackInfo(artist=t.get("artist"), title=t.get("title"), youtube_id=rid, hhmm=hhmm)
        unconfirmed = bool((s.get("artist") or s.get("title")) and not rid)
    nameless = not (info.artist or info.title)
    return info, (["META_INCOMPLETE"] if unconfirmed or nameless else [])


def _run_track_from_meta(meta: dict) -> dict | None:
    """Timeline entry under the region midpoint (finalisation paths that have no segment plan). The
    segmenter uses the midpoint of the region's run; without a plan the region's own midpoint is the
    nearest stand-in, so a failed capture spanning a change is named like an analysed one (review N1)."""
    try:
        start = (meta.get("capture_health") or {}).get("buffer_start_frame") or 0
        start += (meta["region"]["in_frame"] + meta["region"]["out_frame"]) // 2
    except (KeyError, TypeError):
        return None
    current = None
    for e in sorted(
        (e for e in meta.get("timeline") or [] if isinstance(e.get("frame"), int)), key=lambda e: e["frame"]
    ):
        if e.get("kind") == "track" and e["frame"] <= start:
            current = {k: e.get(k) for k in ("youtube_id", "title", "artist")}
    return current


def _dedupe(codes: list[str]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(codes))


class AnalysisPipeline:
    name = "real"

    def __init__(
        self,
        *,
        models: str | None = None,
        models_args: dict | None = None,
        job_timeout_s: float = 120.0,
        analyze_timeout_s: float = 60.0,
        boot_timeout_s: float = 300.0,
        max_jobs_per_child: int = 50,
        max_rss_bytes: float = 2.5e9,
        retry_delay_s: float = 0.5,
        boot_backoff_s: tuple[float, float] = (1.0, 30.0),
        idle_boot_retry_s: float = 300.0,
        eager_boot: bool = True,
        nice: int = 10,
        cache_size: int = 32,
        disk_cache_max_entries: int | None = None,
        disk_cache_max_bytes: int | None = None,
    ):
        env_args = os.environ.get(ARGS_ENV)
        self.models = models or os.environ.get(MODELS_ENV) or DEFAULT_MODELS
        self.models_args = (
            models_args if models_args is not None else (json.loads(env_args) if env_args else {})
        )
        self.job_timeout_s = job_timeout_s
        self.analyze_timeout_s = analyze_timeout_s
        self.boot_timeout_s = boot_timeout_s
        self.max_jobs_per_child = max_jobs_per_child
        self.max_rss_bytes = max_rss_bytes
        self.retry_delay_s = retry_delay_s
        self.boot_backoff_s = boot_backoff_s
        self.idle_boot_retry_s = idle_boot_retry_s
        self.eager_boot = eager_boot
        self.nice = nice
        self.cache_size = cache_size
        # S4: the /analyze disk cache is an LRU (by mtime), capped at 500 entries or 2 GB, whichever first
        self.disk_cache_max_entries = int(
            disk_cache_max_entries or os.environ.get("CRATE_ANALYZE_CACHE_MAX_ENTRIES") or 500
        )
        self.disk_cache_max_bytes = int(
            disk_cache_max_bytes or float(os.environ.get("CRATE_ANALYZE_CACHE_MAX_BYTES") or 2e9)
        )
        self._analyzer_id: tuple[object, str] | None = None
        self._pinned_cache: dict[str, str] | None = None

        self._ctx: AppContext | None = None
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._child: ChildProcess | None = None
        self._booting = False
        self._booting_child: ChildProcess | None = None
        self._boot_error: str | None = None
        self._boot_failures = 0
        self._next_boot_at = 0.0
        self._idle_boot_at = 0.0
        self._logged_boot_errors: set[str] = set()
        self._q: collections.deque[_AnalyzeJob] = collections.deque()
        self._qlock = threading.Lock()
        self._cache: collections.OrderedDict[str, dict] = collections.OrderedDict()
        self._cache_lock = threading.Lock()
        self.stats = {"boots": 0, "boot_failures": 0, "recycles": 0, "jobs": 0}

    # --- Pipeline protocol ---

    def start(self, ctx: AppContext) -> None:
        self._ctx = ctx
        if self.models != DEFAULT_MODELS:
            log.warning("analysis uses non-default models", extra={"models": self.models})
        self._thread = threading.Thread(target=self._run, name="pipeline", daemon=True)
        self._thread.start()
        self.kick()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        for child in (self._child, self._booting_child):
            if child is not None:
                child.kill()  # a running job fails at once; the worker requeues it without an error
        if self._thread:
            self._thread.join(timeout=8)
        if self._child is not None:
            self._child.kill()
        with self._qlock:
            while self._q:
                job = self._q.popleft()
                job.error = AnalyzeError(503, "NOT_READY", "service stopping", True)
                job.done.set()

    def kick(self) -> None:
        self._wake.set()

    def checks(self) -> dict[str, tuple[bool, str]]:
        alive = self._thread is not None and self._thread.is_alive()
        child = self._child
        if child is not None and child.alive:
            models = (
                True,
                f"loaded in child pid {child.pid} (load_count {child.info.get('load_count')}, "
                f"{child.jobs} jobs, {self.models.split(':')[-1]})",
            )
        elif self._boot_error:
            models = (False, f"model load failed: {self._boot_error}")
        elif self._booting:
            models = (False, "loading models")
        else:
            models = (True, "child not running; starts on the next job")
        return {"models": models, "worker": (alive, "pipeline worker " + ("running" if alive else "stopped"))}

    # --- worker loop ---

    def _run(self) -> None:
        if self.eager_boot:
            self._try_idle_boot()
        while not self._stop.is_set():
            self._wake.wait(timeout=1.0)
            self._wake.clear()
            while not self._stop.is_set():
                try:
                    if self._serve_analyze():
                        continue
                    if not self.process_next():
                        break
                except Exception as e:  # the DB itself failed; never let the worker die
                    log.exception("pipeline iteration failed")
                    assert self._ctx is not None
                    self._ctx.record_error("PIPELINE_ERROR", f"{type(e).__name__}: {e}")
                    self._sleep(self.retry_delay_s)
            if self.eager_boot and not self._stop.is_set():
                self._try_idle_boot()

    def _sleep(self, s: float) -> None:
        self._stop.wait(s)

    def _try_idle_boot(self) -> None:
        c = self._child
        if (c is not None and c.alive) or time.monotonic() < self._idle_boot_at:
            return
        try:
            self._ensure_child(wait=False)
        except Exception as e:  # never let an idle boot kill the worker thread
            if not isinstance(e, ChildBootError):
                log.exception("idle model load failed")
            self._idle_boot_at = time.monotonic() + self.idle_boot_retry_s

    def _ensure_child(self, *, wait: bool = True) -> ChildProcess:
        c = self._child
        if c is not None and c.alive:
            return c
        if c is not None:
            c.kill()
            self._child = None
        delay = self._next_boot_at - time.monotonic()
        if delay > 0:
            if not wait:
                raise ChildBootError(f"back-off after a failed model load: {self._boot_error}")
            self._sleep(delay)
        if self._stop.is_set():
            raise ChildBootError("service stopping")
        child = ChildProcess(self.models, self.models_args, nice=self.nice)
        self._booting_child = child  # stop() kills a child that is still loading its models
        self._booting = True
        self.stats["boots"] += 1
        try:
            child.start(self.boot_timeout_s)
        except ChildBootError as e:
            if self._stop.is_set():
                raise
            msg = str(e)
            self._boot_failures += 1
            self.stats["boot_failures"] += 1
            self._boot_error = msg
            lo, hi = self.boot_backoff_s
            self._next_boot_at = time.monotonic() + min(hi, lo * 2 ** (self._boot_failures - 1))
            if msg not in self._logged_boot_errors:  # T41: once per distinct failure
                self._logged_boot_errors.add(msg)
                log.error("analysis models failed to load", extra={"error": msg, "models": self.models})
                assert self._ctx is not None
                self._ctx.record_error("ANALYZER_UNAVAILABLE", f"model load failed: {msg}")
            raise
        finally:
            self._booting = False
            self._booting_child = None
        self._boot_error, self._boot_failures, self._next_boot_at = None, 0, 0.0
        self._logged_boot_errors.clear()
        self._child = child
        return child

    def _after_job(self, child: ChildProcess) -> None:
        """A14: recycle after N jobs or when the child's peak RSS passes the cap (not an attempt)."""
        self.stats["jobs"] += 1
        if child.jobs >= self.max_jobs_per_child or child.maxrss > self.max_rss_bytes:
            log.info("recycling analysis child", extra={"jobs": child.jobs, "maxrss": child.maxrss})
            self.stats["recycles"] += 1
            child.stop()
            if self._child is child:
                self._child = None

    def _pinned(self) -> dict[str, str]:
        if self._pinned_cache is None:
            from .golden import snapshot

            self._pinned_cache = dict(snapshot.pinned_stamp())
        return self._pinned_cache

    def _stamp(self, child: ChildProcess | None) -> dict[str, str]:
        """F17 interface: the golden harness stamp (``golden.snapshot.pinned_stamp()``, six keys incl.
        ``estimators_code``) with the child's real model stamps on top, so a result from other weights or
        fakes never matches the pinned stamp (it reads as stale, never as current)."""
        st = dict(self._pinned())
        got = (child.info.get("stamp") if child else None) or {}
        for k in STAMP_KEYS:  # no child stamp (models never loaded): unknown, never the pinned value
            st[k] = str(got.get(k, "unknown"))
        return st

    def _analyzer_version(self, child: ChildProcess | None) -> dict:
        stamp = dict((child.info.get("stamp") if child else None) or {})
        av = {k: str(stamp.get(k, "unknown")) for k in STAMP_KEYS}
        if "torch" in stamp:
            av["torch"] = str(stamp["torch"])
        pinned = self._stamp(child)
        av.update({k: pinned[k] for k in ("beat_this", "skey", "essentia", "estimators_code")})
        # result.v1 types these two as integers; the string forms of the pinned stamp go in signals.estimators
        av["segmenter"] = SEGMENTER_VERSION
        av["signals_schema"] = 1
        return av

    def _stamped(self, signals: object, child: ChildProcess | None) -> object:
        """``signals.estimators`` = the full pinned stamp (what ``crate-golden export`` compares)."""
        if isinstance(signals, dict):
            signals = signals | {"estimators": self._stamp(child)}
        return signals

    # --- captures ---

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
            last = json.loads(row["last_error"]) if row["last_error"] else {}
            code = "ANALYZER_UNAVAILABLE" if last.get("code") == "ANALYZER_UNAVAILABLE" else "ANALYSIS_FAILED"
            self._finalize(
                dict(row), code, "received", f"{MAX_ATTEMPTS} failed attempts: {last.get('message')}"
            )
            return True
        with ctx.store.tx() as conn:  # attempts committed before the work starts
            cap.transition(conn, cid, "received", "analyzing", now=ctx.now(), attempts=row["attempts"] + 1)
        fault("analyzing")
        row = dict(row) | {"attempts": row["attempts"] + 1}
        try:
            # Circuit open (>= MAX_ATTEMPTS boots failed in a row): inside the back-off window an attempt
            # fails at once with the cached error instead of sleeping it out, so every later capture turns
            # red in seconds, not minutes (review S1). A boot is tried again once the window has passed.
            child = self._ensure_child(wait=self._boot_failures < MAX_ATTEMPTS)
        except ChildBootError as e:
            if self._stop.is_set():
                return self._requeue(cid)
            return self._attempt_failed(row, "ANALYZER_UNAVAILABLE", f"model load failed: {e}")
        meta = json.loads(row["meta"])
        cdir = Path(row["dir"])
        ingest = json.loads(row["ingest_reasons"] or "[]")
        job = {
            "type": "capture",
            "buffer": str(cdir / "buffer.wav"),
            "meta": meta,
            "clip_path": str(cdir / "clip.wav"),
            "force_skip": "SILENT_CAPTURE" in ingest,
        }
        t0 = time.monotonic()
        try:
            reply = child.run(job, self.job_timeout_s)
        except ChildError as e:
            if self._stop.is_set():
                return self._requeue(cid)
            return self._attempt_failed(row, "ANALYSIS_ATTEMPT_FAILED", f"child {e.kind}: {e}")
        self._after_job(child)
        if not reply.get("ok"):
            kind, err = reply.get("error_kind"), str(reply.get("error"))
            if kind == "buffer_unreadable":
                log.error("buffer.wav unreadable", extra={"capture_id": cid, "error": err})
                self._finalize(row, "BUFFER_UNREADABLE", "analyzing", err)
            elif kind == "segment_error":  # meta does not describe the audio: retrying cannot help
                log.error("capture meta does not fit its audio", extra={"capture_id": cid, "error": err})
                self._finalize(row, "ANALYSIS_FAILED", "analyzing", err)
            else:
                self._attempt_failed(row, "ANALYSIS_ATTEMPT_FAILED", f"child {kind}: {err}")
            return True
        try:
            result, notes = self._capture_result(row, meta, ingest, reply, child)
        except Exception as e:
            log.exception("analysis reply rejected", extra={"capture_id": cid})
            return self._attempt_failed(
                row, "ANALYSIS_ATTEMPT_FAILED", f"result rejected: {type(e).__name__}: {e}"
            )
        ref = f"analysis-{row['attempts']}.json"
        self._write_analysis(cdir / ref, result, notes, cid)
        fault("after_result")
        try:
            with ctx.store.tx() as conn:
                self._commit(conn, cid, "analyzing", result, ref, float(reply["clip_len_s"]))
        except Exception as e:
            log.exception("commit failed", extra={"capture_id": cid})
            return self._attempt_failed(
                row, "ANALYSIS_ATTEMPT_FAILED", f"commit failed: {type(e).__name__}: {e}"
            )
        fault("after_event_append")
        log.info(
            "capture analysed",
            extra={
                "capture_id": cid,
                "level": result["level"],
                "seconds": round(time.monotonic() - t0, 3),
                "child_s": round(float(reply.get("child_s") or 0), 3),
                "notes": notes,
            },
        )
        ctx.after_delivery(cid)
        return True

    def _capture_result(
        self, row: dict, meta: dict, ingest: list[str], reply: dict, child: ChildProcess
    ) -> tuple[dict, list[str]]:
        ctx = self._ctx
        assert ctx is not None
        plan = reply["plan"]
        notes = list(plan.get("notes") or [])
        if "PEAK_MISMATCH" in notes:  # A3: a note only, never a level
            log.error(
                "PEAK_MISMATCH: meta peak and sample peak disagree", extra={"capture_id": row["capture_id"]}
            )
        track, name_reasons = track_for(meta, plan.get("track"))
        extras = _dedupe([*ingest, *plan["caller_reasons"], *name_reasons])
        sc = ScoreContext(
            key_enabled=self._key_enabled(),
            octave_crop=True,  # M1 leader ruling: octave-only doubt still crops (even bars, lower octave)
            track_from_clip=True,  # M1 Live run: no reliable song info -> track named like the clip
            clip_len_s=float(reply["clip_len_s"]),
            capture_id=row["capture_id"],
            track=track,
            system_reasons=extras,
            segment=plan.get("segment"),
            analyzer_version=self._analyzer_version(child),
        )
        if reply.get("signals") is None:
            every = [*plan["reasons"], *ingest]
            primary = next((r for r in SKIP_PRIMARY if r in every), "ANALYSIS_FAILED")
            rest = [r for r in (*plan["reasons"], *extras) if r != primary and r in CALLER_SYSTEM_REASONS]
            result = failure_result(
                primary, dataclasses.replace(sc, system_reasons=_dedupe(rest)), ctx.thresholds
            )
        else:
            result = score(self._stamped(reply["signals"], child), sc, ctx.thresholds)
        contracts.validate("result", result)  # G6: never a level-less or malformed row
        return result, notes

    def _write_analysis(self, path: Path, result: dict, notes: list[str], cid: str) -> None:
        """One file per attempt; a failed write is logged and never blocks the commit (T50)."""
        assert self._ctx is not None
        try:
            self._ctx.library.write_json(path, result | {"pipeline_notes": notes}, overwrite=True)
        except Exception:
            log.exception(
                "could not write the analysis file; result kept in the DB", extra={"capture_id": cid}
            )

    def _requeue(self, cid: str) -> bool:
        """Service stopping mid-job: back to ``received`` (attempts kept), no error (T38)."""
        ctx = self._ctx
        assert ctx is not None
        with ctx.store.tx() as conn:
            if cap.get_state(conn, cid) == "analyzing":
                cap.transition(conn, cid, "analyzing", "received", now=ctx.now())
        return True

    def _attempt_failed(self, row: dict, code: str, why: str) -> bool:
        ctx = self._ctx
        assert ctx is not None
        cid = row["capture_id"]
        log.error(
            "analysis attempt failed", extra={"capture_id": cid, "attempt": row["attempts"], "error": why}
        )
        with ctx.store.tx() as conn:
            cap.record_error(conn, code, why, cid, ctx.now())
            if cap.get_state(conn, cid) == "analyzing":
                cap.transition(
                    conn,
                    cid,
                    "analyzing",
                    "received",
                    now=ctx.now(),
                    last_error={"code": code, "message": why[:300]},
                )
        self._sleep(self.retry_delay_s)
        return True

    def _finalize(self, row: dict, code: str, frm: str, why: str) -> None:
        """Red final result + insert event without the child (review B1). ``clip.wav`` is cut here if the
        buffer is readable and no attempt cut it (A9); otherwise the event keeps the buffer path and F8
        fails the insert loudly."""
        ctx = self._ctx
        assert ctx is not None
        cid = row["capture_id"]
        meta = json.loads(row["meta"])
        cdir = Path(row["dir"])
        clip = cdir / "clip.wav"
        region = meta["region"]
        clip_len = (region["out_frame"] - region["in_frame"]) / meta["audio"]["sample_rate"]
        if code != "BUFFER_UNREADABLE":
            try:
                from .audio.cut import cut_clip

                clip_len = cut_clip(
                    cdir / "buffer.wav", region["in_frame"], region["out_frame"], clip
                ).duration_s
            except Exception as e:
                log.error(
                    "could not cut clip.wav for a failed capture", extra={"capture_id": cid, "error": str(e)}
                )
        track, name_reasons = track_for(meta, _run_track_from_meta(meta))
        ingest = json.loads(row.get("ingest_reasons") or "[]")
        extra = tuple(r for r in _dedupe([*ingest, *name_reasons]) if r != code)
        sc = ScoreContext(
            key_enabled=self._key_enabled(),
            octave_crop=True,  # M1 leader ruling: octave-only doubt still crops (even bars, lower octave)
            track_from_clip=True,  # M1 Live run: no reliable song info -> track named like the clip
            clip_len_s=clip_len,
            capture_id=cid,
            track=track,
            system_reasons=extra,
            analyzer_version=self._analyzer_version(self._child),
        )
        result = failure_result(code, sc, ctx.thresholds)
        ref = f"analysis-{max(1, row['attempts'])}.json"
        self._write_analysis(cdir / ref, result, [], cid)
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

    # --- /analyze ---

    def analyzer_id(self) -> str:
        """What changes an answer for the same audio (A8): service version, the thresholds' full content
        (not only their version: content edits without a bump happen, review S2), segmenter, models and
        their args, the model manifest and ``estimators_code`` (estimator source and knobs, as F17 stamps)."""
        assert self._ctx is not None
        th = self._ctx.thresholds
        if self._analyzer_id is not None and self._analyzer_id[0] is th:
            return self._analyzer_id[1]
        parts = [
            __version__,
            th.version,
            hashlib.sha256(repr(th).encode()).hexdigest(),
            str(SEGMENTER_VERSION),
            f"features.key={self._key_enabled()}",  # M1: the flag changes the level and the name
        ]
        parts += [
            self.models,
            json.dumps(self.models_args, sort_keys=True),
            self._pinned()["estimators_code"],
        ]
        if self.models == DEFAULT_MODELS:
            try:
                from .estimators.fetch import manifest_path

                parts.append(hashlib.sha256(manifest_path().read_bytes()).hexdigest())
            except Exception:
                parts.append("no-manifest")
        aid = hashlib.sha256("\x00".join(parts).encode()).hexdigest()[:16]
        self._analyzer_id = (th, aid)  # memo per thresholds object (they are swapped, never mutated)
        return aid

    def cache_key(self, real: str, st: os.stat_result, region: dict | None) -> str:
        reg = None if region is None else [float(region["start_s"]), float(region["end_s"])]
        raw = json.dumps([real, st.st_ino, st.st_size, st.st_mtime_ns, reg, self.analyzer_id()])
        return hashlib.sha256(raw.encode()).hexdigest()

    def _cache_dir(self) -> Path:
        assert self._ctx is not None
        return self._ctx.cfg.state_dir / "analyze-cache"

    def _cache_file(self, key: str) -> Path:
        # the analyzer id prefix lets a write drop every entry of an older analyzer (they can never hit)
        return self._cache_dir() / f"{self.analyzer_id()}-{key}.json"

    def cache_get(self, key: str) -> dict | None:
        with self._cache_lock:
            if key in self._cache:
                self._cache.move_to_end(key)
                return json.loads(json.dumps(self._cache[key]))
        p = self._cache_file(key)
        try:
            hit = json.loads(p.read_text())
        except (OSError, ValueError):
            return None
        if not isinstance(hit, dict) or hit.get("schema") != "result/1":
            return None
        try:
            os.utime(p)  # LRU: a disk hit is a use
        except OSError:
            pass
        self._cache_put(key, hit, disk=False)
        return hit

    def _cache_put(self, key: str, result: dict, *, disk: bool = True) -> None:
        with self._cache_lock:
            self._cache[key] = result
            self._cache.move_to_end(key)
            while len(self._cache) > self.cache_size:
                self._cache.popitem(last=False)
        if disk:
            d = self._cache_dir()
            try:
                d.mkdir(parents=True, exist_ok=True)
                tmp = d / f".{key}.{os.getpid()}.tmp"
                tmp.write_text(json.dumps(result))
                os.replace(tmp, self._cache_file(key))
            except OSError:
                log.warning("analyze cache write failed", extra={"key": key})
            self._cache_trim()

    def _cache_trim(self) -> None:
        """Drop other analyzers' entries, then the least recently used until both caps hold (S4)."""
        prefix = self.analyzer_id() + "-"
        files: list[tuple[float, int, Path]] = []
        try:
            for p in self._cache_dir().iterdir():
                if not p.name.endswith(".json") or p.name.startswith("."):
                    continue
                try:
                    if not p.name.startswith(prefix):
                        p.unlink()
                        continue
                    stt = p.stat()
                except OSError:
                    continue
                files.append((stt.st_mtime, stt.st_size, p))
        except OSError:
            return
        files.sort(key=lambda f: f[0])  # oldest first
        total = sum(f[1] for f in files)
        while files and (len(files) > self.disk_cache_max_entries or total > self.disk_cache_max_bytes):
            _, size, p = files.pop(0)
            try:
                p.unlink()
            except OSError:
                pass
            total -= size

    def analyze(self, real: str, st: os.stat_result, region: dict | None) -> dict:
        """Synchronous analysis of a Live clip file (already validated by the API). Raises AnalyzeError."""
        key = self.cache_key(real, st, region)
        hit = self.cache_get(key)
        if hit is not None:
            return hit
        job = _AnalyzeJob(real, region, deadline=time.monotonic() + self.analyze_timeout_s)
        with self._qlock:
            self._q.append(job)
        self.kick()
        if not job.done.wait(self.analyze_timeout_s):
            job.cancelled = True
            raise AnalyzeError(
                504, "ANALYSIS_TIMEOUT", f"no result within {self.analyze_timeout_s:.0f} s; retry", True
            )
        if job.error is not None:
            raise job.error
        assert job.result is not None
        if job.cacheable:
            self._cache_put(key, job.result)
        return job.result

    def _serve_analyze(self) -> bool:
        with self._qlock:
            job = None
            while self._q:
                j = self._q.popleft()
                if not j.cancelled and time.monotonic() < j.deadline:
                    job = j
                    break
        if job is None:
            return False
        try:
            self._run_analyze(job)
        finally:
            job.done.set()
        return True

    def _run_analyze(self, job: _AnalyzeJob) -> None:
        ctx = self._ctx
        assert ctx is not None
        try:
            child = self._ensure_child(wait=False)
        except ChildBootError as e:
            job.error = AnalyzeError(503, "NOT_READY", f"analysis models unavailable: {e}", True)
            return
        left = job.deadline - time.monotonic()
        try:
            reply = child.run(
                {"type": "analyze", "path": job.path, "region": job.region}, min(left, self.job_timeout_s)
            )
        except ChildError as e:
            if e.kind == "timeout":
                job.error = AnalyzeError(504, "ANALYSIS_TIMEOUT", "analysis timed out; retry", True)
            elif self._stop.is_set():
                job.error = AnalyzeError(503, "NOT_READY", "service stopping", True)
            else:
                log.error("analyze job failed", extra={"error": str(e)})
                job.result = self._analyze_failure(job.path)
            return
        self._after_job(child)
        if not reply.get("ok"):
            kind = reply.get("error_kind")
            if kind == "unsupported_audio":
                job.error = AnalyzeError(
                    415, "UNSUPPORTED_AUDIO", "cannot decode this file (WAV, AIFF or FLAC only)"
                )
            elif kind == "bad_region":
                job.error = AnalyzeError(400, "BAD_REQUEST", "region outside the file")
            else:
                log.error("analyze job failed", extra={"error": reply.get("error")})
                job.result = self._analyze_failure(job.path)
            return
        sc = ScoreContext(
            key_enabled=self._key_enabled(),
            octave_crop=True,  # M1 leader ruling: octave-only doubt still crops (even bars, lower octave)
            track_from_clip=True,  # M1 Live run: no reliable song info -> track named like the clip
            clip_len_s=float(reply["clip_len_s"]),
            capture_id=None,
            track=TrackInfo(title=Path(job.path).stem),
            segment=reply["plan"]["segment"],
            analyzer_version=self._analyzer_version(child),
        )
        try:
            result = score(self._stamped(reply["signals"], child), sc, ctx.thresholds)
            contracts.validate("result", result)
        except (SignalsError, contracts.ContractError, ValueError) as e:
            log.error("analyze result rejected", extra={"error": str(e)})
            job.result = self._analyze_failure(job.path)
            return
        job.result, job.cacheable = result, True

    def _key_enabled(self) -> bool:
        """``features.key`` (M1); the pure scorer defaults to on, the service to the config (MVP: off)."""
        return bool(self._ctx is not None and self._ctx.cfg.features_key)

    def _analyze_failure(self, path: str) -> dict:
        """m5/T81: red ``ANALYZER_UNAVAILABLE``, no warp, ``? `` prefix (on the file name; F14 applies it
        to the clip's own name). Never cached."""
        assert self._ctx is not None
        sc = ScoreContext(
            key_enabled=self._key_enabled(),
            octave_crop=True,  # M1 leader ruling: octave-only doubt still crops (even bars, lower octave)
            track_from_clip=True,  # M1 Live run: no reliable song info -> track named like the clip
            clip_len_s=0.0,
            track=TrackInfo(title=Path(path).stem),
            analyzer_version=self._analyzer_version(self._child),
        )
        return failure_result(
            "ANALYZER_UNAVAILABLE", sc, self._ctx.thresholds, original_clip_name=Path(path).stem
        )


__all__ = ["AnalysisPipeline", "AnalyzeError", "track_for"]
