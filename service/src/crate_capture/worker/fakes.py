"""Fake estimators for the analysis child (CI, F19 chaos, bench plumbing). Never loads weights.

``crate_capture.worker.fakes:clicks`` finds clicks in the audio (rising edges over 30 % of the peak), so on
a synthetic click track its beats are the true click times in the coordinates the child passes in (a wrong
``clip_offset_s`` shows up as a marker off the click). Keys are scripted. Behaviour knobs (all JSON args):

- ``key`` / ``es_key``: S-KEY top key / edma key (``None`` = that estimator gives nothing)
- ``margin``: S-KEY top-1 probability minus top-2
- ``c_es``: Essentia confidence; ``tick_scale``: Essentia ticks spacing factor (2 = half tempo)
- ``raise_beat``, ``raise_key``, ``raise_rhythm``: that estimator raises
- ``nan_beats``: Beat This returns NaN beats; ``empty_beats``: no beats
- ``crash``: ``segv`` | ``sigkill`` | ``exit`` (the child dies mid-job); ``sleep_s``: hang per job
- ``trigger_peak``: crash/sleep only on audio whose peak is above this (a "poison file")
- ``print_noise``: write to Python stdout and C-level fd 1 during the job (T27)
- ``boot_error``: raise at load (A4); ``boot_sleep_s``
- ``accent_rel``: downbeats are the onsets above this share of the peak (accented clicks, M1) instead of
  every 4th beat
- ``stamp``: the estimator stamp the fake reports (default ``fake`` everywhere)
- ``count_file``: append one line per model call (``beat <seconds>``/``key``/``rhythm``) - the call counter
"""

from __future__ import annotations

import os
import signal
import sys
import time

import numpy as np

from crate_capture.estimators.signals import Models

SKEY_CLASSES = [
    "A Major", "Bb Major", "B Major", "C Major", "C# Major", "D Major", "D# Major", "E Major",
    "F Major", "F# Major", "G Major", "G# Major", "B minor", "C minor", "C# minor", "D minor",
    "D# minor", "E minor", "F minor", "F# minor", "G minor", "G# minor", "A minor", "Bb minor",
]  # fmt: skip
_CANON = {"C#": "Db", "D#": "Eb", "F#": "F#", "G#": "Ab"}

load_count = 0


def onsets(y: np.ndarray, sr: int, rel: float = 0.3, min_gap_s: float = 0.08) -> np.ndarray:
    """Rising edges where |y| crosses ``rel`` x peak, at least ``min_gap_s`` apart (seconds)."""
    y = np.abs(np.asarray(y, dtype=np.float64))
    if not len(y) or y.max() <= 0:
        return np.zeros(0)
    above = y > rel * y.max()
    idx = np.flatnonzero(above & ~np.concatenate(([False], above[:-1])))
    out: list[int] = []
    for i in idx:
        if not out or i - out[-1] >= min_gap_s * sr:
            out.append(int(i))
    return np.asarray(out, dtype=np.float64) / sr


def _class_index(name: str) -> int:
    tonic, mode = name.split()
    for i, c in enumerate(SKEY_CLASSES):
        t, m = c.split()
        if m.lower() == mode.lower() and _CANON.get(t, t) == tonic:
            return i
    raise ValueError(f"unknown key {name!r}")


def _count(path: str | None, what: str) -> None:
    if path:
        with open(path, "a") as f:
            f.write(what + "\n")


def clicks(
    *,
    key: str | None = "A minor",
    es_key: str | None = "same",
    margin: float = 0.8,
    c_es: float = 4.0,
    tick_scale: float = 1.0,
    raise_beat: bool = False,
    raise_key: bool = False,
    raise_rhythm: bool = False,
    nan_beats: bool = False,
    empty_beats: bool = False,
    crash: str | None = None,
    sleep_s: float = 0.0,
    trigger_peak: float | None = None,
    print_noise: bool = False,
    boot_error: str | None = None,
    boot_sleep_s: float = 0.0,
    count_file: str | None = None,
    stamp: dict | None = None,
    accent_rel: float | None = None,
) -> Models:
    global load_count
    if boot_sleep_s:
        time.sleep(boot_sleep_s)
    if boot_error:
        raise RuntimeError(boot_error)
    load_count += 1
    es_name = key if es_key == "same" else es_key

    def misbehave(y: np.ndarray) -> None:
        if print_noise:
            print("fake model chatter on stdout")
            os.write(1, b"fake C-level chatter on fd 1\n")
        if trigger_peak is not None and not (len(y) and float(np.max(np.abs(y))) > trigger_peak):
            return
        if sleep_s:
            time.sleep(sleep_s)
        if crash == "segv":
            os.kill(os.getpid(), signal.SIGSEGV)
        if crash == "sigkill":
            os.kill(os.getpid(), signal.SIGKILL)
        if crash == "exit":
            os._exit(7)

    def beat(y22k: np.ndarray):
        _count(count_file, f"beat {len(y22k) / 22050:.2f}")
        misbehave(y22k)
        if raise_beat:
            raise RuntimeError("fake beat model failure")
        if empty_beats:
            return np.zeros(0), np.zeros(0)
        b = onsets(y22k, 22050)
        if nan_beats:
            b = np.full(len(b), np.nan)
        if accent_rel is not None:
            return b, onsets(y22k, 22050, rel=accent_rel)
        return b, b[::4]

    def rhythm(y44k: np.ndarray):
        _count(count_file, "rhythm")
        if raise_rhythm:
            raise RuntimeError("fake rhythm failure")
        b = onsets(y44k, 44100)
        if tick_scale != 1.0 and len(b) > 1:
            b = b[0] + (b - b[0]) * tick_scale
        return b, c_es

    def es_keys(y44k: np.ndarray):
        return {"edma": (es_name, 0.8) if es_name else None, "temperley": None, "bgate": None}

    class SKey:
        class_names = SKEY_CLASSES

        def probs(self, w: np.ndarray) -> np.ndarray:
            _count(count_file, "key")
            if raise_key or key is None:
                raise RuntimeError("fake key model failure")
            rest = (1.0 - margin) / 2.0
            p = np.full(24, max(0.0, (1.0 - margin - rest) / 22.0))
            p[_class_index(key)] = margin + rest
            p[(_class_index(key) + 1) % 24] = rest
            return p / p.sum()

    sys.stderr.write(f"fake models loaded (pid {os.getpid()})\n")
    return Models(
        beat_this=beat,
        skey=SKey(),
        rhythm=rhythm,
        es_keys=es_keys,
        stamp=stamp or {"beat_this": "fake", "skey": "fake", "essentia": "fake"},
    )
