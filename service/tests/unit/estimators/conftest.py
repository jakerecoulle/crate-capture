"""Shared helpers for F4 tests. Nothing here loads model weights (CI never loads S-KEY)."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import numpy as np
import pytest

from crate_capture.estimators.signals import Models

SERVICE = Path(__file__).resolve().parents[3]

# 24 S-KEY class names in the vendored order (key_detection.key_map), copied so tests need no torch.
SKEY_CLASSES = [
    "A Major", "Bb Major", "B Major", "C Major", "C# Major", "D Major", "D# Major", "E Major",
    "F Major", "F# Major", "G Major", "G# Major", "B minor", "C minor", "C# minor", "D minor",
    "D# minor", "E minor", "F minor", "F# minor", "G minor", "G# minor", "A minor", "Bb minor",
]  # fmt: skip


def load_make():
    spec = importlib.util.spec_from_file_location("f4_synthetic_make", SERVICE / "golden/synthetic/make.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="session")
def make_mod():
    return load_make()


def one_hot(name: str, p1: float = 0.8) -> np.ndarray:
    v = np.full(24, (1 - p1) / 23)
    v[SKEY_CLASSES.index(name)] = p1
    return v


class FakeSKey:
    class_names = SKEY_CLASSES

    def __init__(self, fn=None):
        self.calls: list[np.ndarray] = []
        self.fn = fn or (lambda w: one_hot("C Major"))

    def probs(self, w):
        self.calls.append(np.asarray(w))
        return self.fn(w)


def fake_models(
    beats=None,
    downbeats=None,
    ticks=None,
    c_es=3.8,
    es=None,
    skey=None,
    bt_raises=None,
    rhythm_raises=None,
    key_raises=None,
):
    beats = np.asarray(beats if beats is not None else 0.5 * np.arange(40) + 0.25)
    downbeats = np.asarray(downbeats if downbeats is not None else beats[::4])
    ticks = np.asarray(ticks if ticks is not None else beats)
    es = es if es is not None else {"edma": ("C major", 0.9), "temperley": ("C major", 0.8), "bgate": None}

    def bt(y):
        if bt_raises:
            raise bt_raises
        return beats, downbeats

    def rh(y):
        if rhythm_raises:
            raise rhythm_raises
        return ticks, c_es

    def ek(y):
        if key_raises:
            raise key_raises
        return es

    return Models(
        beat_this=bt, skey=skey or FakeSKey(), rhythm=rh, es_keys=ek, stamp={"signals_schema": "signals/1"}
    )
