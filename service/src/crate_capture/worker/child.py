"""The analysis child (F12): one spawned process that loads the models once and runs jobs.

IPC: JSON bytes over a ``multiprocessing`` pipe (``send_bytes``/``recv_bytes``), never stdout. nnAudio and
friends print, so fd 1 is pointed at fd 2 before anything is imported (T27).

Jobs (parent -> child), one at a time:
- ``{"type":"capture","job_id","buffer","meta","clip_path","force_skip"}``: F7 ``prepare`` (cuts
  ``clip.wav``), then F4 ``extract_signals`` on the segment unless a skip reason applies.
  The child never scores (A1).
- ``{"type":"analyze","job_id","path","region"}``: a Live clip file (WAV/AIFF/FLAC), read-only.
- ``{"type":"stop"}``.

Replies (child -> parent): ``ready`` / ``boot_error`` once, then one ``result`` per job:
``{"type":"result","job_id","ok":true,...}`` or ``{"ok":false,"error_kind","error"}``.

The child exits when the parent goes away: pipe EOF while idle, and a ppid watchdog while busy (T36).
"""

from __future__ import annotations

import importlib
import json
import math
import os
import sys
import threading
import time
import traceback
from typing import Any

MAX_S = 120.0
"""Segment cap for ``/analyze`` (spec §4.1 ``max_s``)."""

FAULT_ENV = "CRATE_CHILD_FAULT"
"""Test-only IPC faults: ``garbage``, ``stale``, ``exit0``, ``oversize`` (each applies to every job)."""


def _redirect_stdout() -> None:
    try:
        sys.stdout.flush()
    except Exception:
        pass
    os.dup2(2, 1)  # C-level writes to fd 1 land in stderr
    sys.stdout = sys.stderr


def _watch_parent(parent_pid: int) -> None:
    def run() -> None:
        while True:
            if os.getppid() != parent_pid:
                os._exit(3)
            time.sleep(0.5)

    threading.Thread(target=run, name="ppid-watch", daemon=True).start()


def maxrss_bytes() -> int:
    import resource

    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(r if sys.platform == "darwin" else r * 1024)


def load_factory(spec: str):  # noqa: ANN201
    mod, _, attr = spec.partition(":")
    return getattr(importlib.import_module(mod), attr), importlib.import_module(mod)


def _send(conn, obj: dict) -> None:  # noqa: ANN001
    conn.send_bytes(json.dumps(obj, default=_jsonable).encode())


def _jsonable(o: Any) -> Any:
    import numpy as np

    if isinstance(o, np.generic):
        return o.item()
    if isinstance(o, np.ndarray):
        return o.tolist()
    raise TypeError(f"not JSON serialisable: {type(o).__name__}")


def _finite(x: Any) -> bool:
    return isinstance(x, int | float) and not isinstance(x, bool) and math.isfinite(x)


def sanitize_meta(t: Any, k: Any) -> tuple[float | None, str | None, list[str]]:
    """Samplette values that passed ingest but are unusable are dropped, never guessed (T09)."""
    from crate_capture.estimators import params as prm
    from crate_capture.scoring.keys import parse_key

    notes = []
    if t is not None and not (
        _finite(t) and prm.get("bpm", "bpm_min") <= float(t) <= prm.get("bpm", "bpm_max")
    ):
        t, notes = None, ["META_INVALID_TEMPO"]
    if t is not None:
        t = float(t)
    if k is not None:
        parsed = parse_key(k) if isinstance(k, str) else None
        if parsed is None:
            notes.append("META_INVALID_KEY")
        k = parsed.name if parsed else None
    return t, k, notes


def run_capture(job: dict, models: Any) -> dict:
    from crate_capture.audio import io
    from crate_capture.audio.cut import CutError
    from crate_capture.audio.segment import SegmentError, metadata_for_run, prepare
    from crate_capture.estimators.signals import extract_signals

    meta = job["meta"]
    try:
        prep = prepare(job["buffer"], meta, job["clip_path"])
    except (io.UnsupportedAudio, CutError) as e:
        return {"ok": False, "error_kind": "buffer_unreadable", "error": f"{type(e).__name__}: {e}"}
    except SegmentError as e:
        return {"ok": False, "error_kind": "segment_error", "error": f"SegmentError: {e}"}
    plan = prep.plan
    notes = list(plan.notes)
    skip = plan.skip_analysis or bool(job.get("force_skip"))
    signals = None
    if not skip:
        t_meta, k_meta, note = metadata_for_run(meta, plan)
        if note:
            notes.append(note)
        t_meta, k_meta, bad = sanitize_meta(t_meta, k_meta)
        notes += bad
        signals = extract_signals(
            prep.segment_samples(),
            plan.sr,
            clip_offset_s=plan.clip_offset_s,
            models=models,
            health=plan.health(meta),
            t_meta=t_meta,
            k_meta=k_meta,
        )
    return {
        "ok": True,
        "signals": signals,
        "skip": skip,
        "clip_len_s": prep.clip.duration_s,
        "plan": {
            "reasons": list(plan.reasons),
            "caller_reasons": list(plan.caller_reasons()),
            "notes": notes,
            "segment": plan.result_segment(),
            "track": plan.track,
            "clip_offset_s": plan.clip_offset_s,
        },
    }


def analyze_segment(n: int, sr: int, region: dict | None) -> tuple[int, int, int, int]:
    """(region a, region b, segment s0, segment s1) in frames: the region (or the file), capped at 120 s
    around its centre."""
    a, b = 0, n
    if region is not None:
        a = int(round(region["start_s"] * sr))
        b = min(n, int(round(region["end_s"] * sr)))
    length = min(b - a, int(round(MAX_S * sr)))
    s0 = max(a, min((a + b) // 2 - length // 2, b - length))
    return a, b, s0, s0 + length


def _open_lossless(path: str):  # noqa: ANN202
    """(frames, rate, read(s0, s1) -> mono float32) for a WAV/AIFF/FLAC file, decoding nothing yet.
    Same checks and errors as ``io.load_audio(path, io.LOSSLESS)``."""
    import soundfile as sf

    from crate_capture.audio import io

    try:
        info = sf.info(path)
    except Exception as e:  # FileNotFoundError, LibsndfileError, RuntimeError, OSError
        raise io.UnsupportedAudio(f"unreadable audio: {e}") from e
    if info.format not in io.LOSSLESS:
        raise io.UnsupportedAudio(f"format {info.format} not accepted")
    if info.frames <= 0 or info.samplerate <= 0:
        raise io.UnsupportedAudio("empty audio")

    def read(s0: int, s1: int):  # noqa: ANN202
        try:
            y, _ = sf.read(path, start=s0, stop=s1, dtype="float32", always_2d=True)
        except Exception as e:
            raise io.UnsupportedAudio(f"corrupt audio: {e}") from e
        if y.shape[0] == 0:
            raise io.UnsupportedAudio("empty audio")
        mono, bad = io.sanitize(io.to_mono(y))
        if bad:  # the child has no log handler: stderr (the service log captures it)
            print(f"analyze: {bad} non-finite samples replaced by 0", file=sys.stderr)
        return mono

    return int(info.frames), int(info.samplerate), read


def run_analyze(job: dict, models: Any) -> dict:
    from crate_capture.audio import io
    from crate_capture.estimators.signals import extract_signals

    try:
        n, sr, read = _open_lossless(job["path"])
    except io.UnsupportedAudio as e:
        return {"ok": False, "error_kind": "unsupported_audio", "error": type(e).__name__}
    a, b, s0, s1 = analyze_segment(n, sr, job.get("region"))
    if b <= a:
        return {"ok": False, "error_kind": "bad_region", "error": "region outside the file"}
    try:
        seg = read(s0, s1)  # S5: decode only the (<= 120 s) segment, never a whole long recording
    except io.UnsupportedAudio as e:
        return {"ok": False, "error_kind": "unsupported_audio", "error": type(e).__name__}
    s1 = s0 + len(seg)
    health = {  # m4: the Live clip is its own timeline (one track, no change)
        "dropped_quanta": 0,
        "playback_rate": None,
        "timeline_present": True,
        "region_spans_tracks": False,
    }
    signals = extract_signals(seg, sr, clip_offset_s=-s0 / sr, models=models, health=health)
    return {
        "ok": True,
        "signals": signals,
        "skip": False,
        "clip_len_s": n / sr,
        "plan": {
            "reasons": [],
            "caller_reasons": [],
            "notes": [],
            "segment": {
                "start_s": s0 / sr,
                "end_s": s1 / sr,
                "active_s": io.active_seconds(seg, sr),
                "bounded_by": ["start" if s0 == 0 else "max", "end" if s1 == n else "max"],
            },
            "track": None,
            "clip_offset_s": -s0 / sr,
        },
    }


def _fault_reply(conn, job: dict, reply: dict) -> bool:  # noqa: ANN001
    f = os.environ.get(FAULT_ENV)
    if not f:
        return False
    if f == "garbage":
        conn.send_bytes(b"\x00not json{")
    elif f == "stale":
        _send(conn, reply | {"job_id": "stale-" + str(job.get("job_id"))})
    elif f == "exit0":
        os._exit(0)
    elif f == "oversize":
        conn.send_bytes(b" " * (33 * 1024 * 1024))
    else:
        return False
    return True


def child_main(conn, factory: str, factory_args: dict, parent_pid: int, nice: int = 10) -> None:  # noqa: ANN001
    for k in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
        os.environ.setdefault(k, "2")
    _redirect_stdout()
    _watch_parent(parent_pid)
    if nice:
        try:
            os.nice(nice)
        except OSError:
            pass
    try:
        fn, mod = load_factory(factory)
        models = fn(**(factory_args or {}))
    except BaseException as e:  # noqa: BLE001 - any boot failure is reported, never hidden
        try:
            _send(conn, {"type": "boot_error", "error": f"{type(e).__name__}: {e}"[:2000]})
        finally:
            return  # noqa: B012
    stamp = dict(getattr(models, "stamp", {}) or {})
    if "torch" in sys.modules:
        stamp.setdefault("torch", str(getattr(sys.modules["torch"], "__version__", "unknown")))
    _send(
        conn,
        {
            "type": "ready",
            "pid": os.getpid(),
            "load_count": int(getattr(mod, "load_count", 1)),
            "stamp": stamp,
            "maxrss": maxrss_bytes(),
        },
    )
    jobs = 0
    while True:
        try:
            raw = conn.recv_bytes()
        except (EOFError, OSError):
            return
        job = json.loads(raw)
        if job.get("type") == "stop":
            return
        t0 = time.perf_counter()
        try:
            run = run_capture if job["type"] == "capture" else run_analyze
            reply = run(job, models)
        except Exception as e:  # an unexpected failure is an attempt failure in the parent
            traceback.print_exc()
            reply = {"ok": False, "error_kind": "exception", "error": f"{type(e).__name__}: {e}"[:2000]}
        jobs += 1
        reply |= {
            "type": "result",
            "job_id": job.get("job_id"),
            "jobs": jobs,
            "load_count": int(getattr(mod, "load_count", 1)),
            "maxrss": maxrss_bytes(),
            "child_s": time.perf_counter() - t0,
        }
        if _fault_reply(conn, job, reply):
            continue
        try:
            _send(
                conn, reply
            )  # NaN/inf travel as JSON NaN tokens: the parent scores them red INVALID_SIGNALS
        except (TypeError, ValueError) as e:
            _send(
                conn,
                {
                    "type": "result",
                    "job_id": job.get("job_id"),
                    "ok": False,
                    "error_kind": "exception",
                    "error": f"unserialisable reply: {e}",
                },
            )
