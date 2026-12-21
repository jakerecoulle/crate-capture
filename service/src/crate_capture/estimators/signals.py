"""Audio -> ``signals/1`` (spec §4.2). The one entry point F12's analysis child calls.

Coordinates: every time in the output is seconds from the start of ``clip.wav`` (wave 1
clarification). The caller passes the analysed segment and ``clip_offset_s`` = clip start minus
segment start (both in buffer seconds); ``0`` when the segment *is* the clip.

F4 fills the estimator fields. ``t_meta``, ``k_meta`` and ``health`` come from the capture
(F12) and are passed through; the defaults are neutral placeholders, not measurements.

R1: a failed or skipped estimator yields ``null``, never a default value that could pass a
green condition (``drift`` 0.0, ``sk_vote`` 1.0, ``c_es`` 5).
"""

from __future__ import annotations

import contextlib
import logging
import sys
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from crate_capture.audio.io import active_seconds, peak, resample, sanitize, to_mono
from crate_capture.estimators import downbeat as dbm
from crate_capture.estimators import keys as km
from crate_capture.estimators import params as prm
from crate_capture.estimators import tempo as tm

log = logging.getLogger(__name__)

SCHEMA = "signals/1"
SR_BT = 22050
SR_SKEY = 22050
SR_ES = 44100
MIN_MODEL_S = 1.0
"""Below this the models are not run (beat and key are meaningless; S-KEY errors on tiny input)."""
TORCH_THREADS = 2


class BeatModel(Protocol):
    def __call__(self, y22k: np.ndarray) -> tuple[np.ndarray, np.ndarray]: ...


class KeyModel(Protocol):
    class_names: list[str]

    def probs(self, window22k: np.ndarray) -> np.ndarray: ...


@dataclass
class Models:
    """Loaded estimators. Real ones come from ``load_models()``; tests inject fakes."""

    beat_this: BeatModel
    skey: KeyModel
    rhythm: Any  # (y44k) -> (ticks, confidence)
    es_keys: Any  # (y44k) -> {profile: (key, strength) | None}
    stamp: dict[str, str] = field(default_factory=dict)


_lock = threading.Lock()
_models: Models | None = None
load_count = 0
"""How many times real weights were loaded in this process (K16: must stay 1)."""


def load_models(models_dir: Path | None = None) -> Models:
    """Load every model once per process (thread-safe). Never downloads."""
    global _models, load_count
    with _lock:
        if _models is not None:
            return _models
        import torch

        from crate_capture.estimators import essentia_key, essentia_rhythm, fetch
        from crate_capture.estimators.beat_this import BeatThis
        from crate_capture.estimators.skey import SKey

        torch.set_num_threads(TORCH_THREADS)
        _quiet_essentia()
        spec = fetch.load_manifest()["beat_this_final0"]
        with contextlib.redirect_stdout(sys.stderr):  # nnAudio prints; stdout is never IPC
            bt = BeatThis(fetch.model_path(spec, models_dir), spec.sha256)
            sk = SKey()
        _models = Models(
            beat_this=bt,
            skey=sk,
            rhythm=essentia_rhythm.rhythm,
            es_keys=essentia_key.es_keys,
            stamp=estimator_stamp(spec.sha256),
        )
        load_count += 1
        return _models


def _quiet_essentia() -> None:
    import essentia

    essentia.log.infoActive = False


def estimator_stamp(bt_sha: str | None = None) -> dict[str, str]:
    """Versions for golden snapshots (gate G1). ``segmenter`` is added by F7/F12."""
    from importlib.metadata import version

    from crate_capture.estimators.skey import SKEY_COMMIT

    try:
        import essentia

        es_v = essentia.__version__
    except Exception:  # pragma: no cover - essentia is a hard dependency
        es_v = "unknown"
    return {
        "beat_this": f"{version('beat-this')}+final0" + (f".{bt_sha[:8]}" if bt_sha else ""),
        "skey": SKEY_COMMIT,
        "essentia": es_v,
        "signals_schema": SCHEMA,
    }


def neutral_health() -> dict[str, Any]:
    return {
        "dropped_quanta": 0,
        "playback_rate": None,
        "timeline_present": False,
        "region_spans_tracks": False,
    }


def _attempt(what: str, fn, *args):
    try:
        return fn(*args)
    except Exception as e:  # K14/K15: an estimator failure is a null, never a crash
        log.warning("estimator failed", extra={"estimator": what, "error": repr(e)})
        return None


def skey_vote(y22k: np.ndarray, model: KeyModel) -> km.KeyVote | None:
    """Windowed S-KEY: 20 s windows, 10 s hop, each peak-normalised and run alone (RSS bound).

    A window votes only if at least ``window_min_active`` of its 50 ms frames are above -50 dBFS:
    peak normalisation would otherwise blow a noise floor up to full scale and let it vote.
    """
    window_s, hop_s = prm.get("key", "window_s"), prm.get("key", "hop_s")
    min_active = prm.get("key", "window_min_active")
    dur = len(y22k) / SR_SKEY
    probs: list[np.ndarray] = []
    for start in km.window_starts(dur, window_s, hop_s):
        a = int(round(start * SR_SKEY))
        w = y22k[a : a + int(round(window_s * SR_SKEY))]
        pk = peak(w)
        if pk <= 0.0 or active_seconds(w, SR_SKEY) < min_active * len(w) / SR_SKEY - 1e-9:
            continue  # silent or near-silent window: no key, no vote
        p = _attempt("skey", model.probs, (w / pk).astype(np.float32))
        if p is not None:
            probs.append(np.asarray(p))
    return km.aggregate(probs, model.class_names)


def _lsfit_dict(ts: tm.TempoSignals, anchor_s: float | None) -> dict[str, Any] | None:
    if ts.fit is None:
        return None
    P = ts.fit.period_s
    pieces = [
        {"start_s": float(p.beats[0]), "end_s": float(p.beats[-1]), "n": len(p.beats), "intercept_s": a}
        for p, a in zip(ts.pieces, ts.fit.intercepts_s, strict=True)
    ]
    j = 0
    if anchor_s is not None:
        dist = [max(0.0, p["start_s"] - anchor_s, anchor_s - p["end_s"]) for p in pieces]
        j = int(np.argmin(dist))
    return {"period_s": P, "intercept_s": pieces[j]["intercept_s"], "anchor_piece": j, "pieces": pieces}


def extract_signals(
    samples: np.ndarray,
    sr: int,
    *,
    clip_offset_s: float = 0.0,
    models: Models | None = None,
    health: dict[str, Any] | None = None,
    t_meta: float | None = None,
    k_meta: str | None = None,
) -> dict[str, Any]:
    """Run every estimator on one segment and return a ``signals/1`` dict.

    ``samples``: the segment (mono or (n, ch)), any rate. ``models``: defaults to the process-wide
    ``load_models()``. Does not validate; ``crate_capture.contracts.validate("signals", out)`` does.
    """
    y, _bad = sanitize(to_mono(samples))
    dur = len(y) / sr if sr else 0.0
    act = active_seconds(y, sr)
    run_models = peak(y) > 0.0 and dur >= MIN_MODEL_S
    if run_models and models is None:
        models = load_models()

    beats = downs = np.zeros(0)
    ticks = np.zeros(0)
    c_es: float | None = None
    es: dict[str, tuple[str, float] | None] = {}
    vote: km.KeyVote | None = None
    if run_models:
        assert models is not None
        y22 = resample(y, sr, SR_BT)
        bt = _attempt("beat_this", models.beat_this, y22)
        if bt is not None:
            beats, downs = (np.asarray(v, dtype=np.float64) for v in bt)
        y44 = resample(y, sr, SR_ES)
        rh = _attempt("essentia_rhythm", models.rhythm, y44)
        if rh is not None:
            ticks, c_es = np.asarray(rh[0], dtype=np.float64), float(rh[1])
        es = _attempt("essentia_key", models.es_keys, y44) or {}
        vote = skey_vote(y22, models.skey)

    beats_clip = np.sort(beats) - clip_offset_s
    downs_clip = np.sort(downs) - clip_offset_s
    lo, hi = prm.get("bpm", "bpm_min"), prm.get("bpm", "bpm_max")
    ts = tm.tempo_signals(beats_clip, bpm_min=lo, bpm_max=hi)
    te = tm.tempo_signals(ticks, bpm_min=lo, bpm_max=hi)
    notes = [
        code
        for code, bad in (("T_BT_IMPLAUSIBLE", ts.implausible), ("T_ES_IMPLAUSIBLE", te.implausible))
        if bad
    ]
    db = dbm.downbeat_signals(beats_clip, downs_clip)
    edma = es.get("edma")

    out: dict[str, Any] = {
        "schema": SCHEMA,
        "active_s": act,
        "n_beats": ts.n_beats,
        "t_bt": ts.bpm,
        "t_es": te.bpm,
        "c_es": c_es
        if (c_es is not None and np.isfinite(c_es) and c_es >= 0 and not te.implausible)
        else None,
        "drift": ts.drift,
        "ibi_cv": ts.ibi_cv,
        "phase_jumps": ts.phase_jumps,
        "downbeat": db.as_dict(),
        "sk_top": [[k, p] for k, p in vote.top] if vote else [],
        "sk_margin": vote.margin if vote else None,
        "sk_vote": vote.vote if vote else None,
        "sk_windows": vote.n_windows if vote else 0,
        "es_key": [edma[0], edma[1]] if edma else None,
        "es_key_alt": {k: ([v[0], v[1]] if v else None) for k, v in es.items() if k != "edma"},
        "t_es_n": te.n_beats,
        # Estimator notes (UPPER_SNAKE). T_*_IMPLAUSIBLE: a fit outside [bpm_min, bpm_max] was nulled;
        # F5 treats the value as missing (as it does any null estimator).
        "notes": notes,
        "t_meta": t_meta,
        "k_meta": k_meta,
        "health": health if health is not None else neutral_health(),
        "beats_clip_s": [float(b) for b in beats_clip],
        "lsfit": _lsfit_dict(ts, db.anchor_s),
    }
    if models is not None and models.stamp:
        out["estimators"] = dict(models.stamp)
    return out
