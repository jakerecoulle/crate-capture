"""Relations between two BPM or key estimates (spec §4.3)."""

from __future__ import annotations

import math
from typing import Literal

from .keys import Key

BpmRel = Literal["same", "octave", "third", "different"]
KeyRel = Literal["same", "relative", "parallel", "fifth", "other"]

EPS = 1e-9
"""Boundaries are inclusive: ``102/100`` is ``same`` at 2 % despite float rounding."""


def _valid_bpm(x: float | None) -> bool:
    return isinstance(x, int | float) and not isinstance(x, bool) and math.isfinite(x) and x > 0


def bpm_rel(a: float | None, b: float | None, tol: float) -> BpmRel:
    """``same`` / ``octave`` (x2 or /2) / ``third`` (x1.5 or /1.5) / ``different``.

    Invalid input (None, <= 0, NaN, inf) is ``different``: it can never count as agreement (R1).
    """
    if not (_valid_bpm(a) and _valid_bpm(b)):
        return "different"
    r = a / b
    if abs(r - 1) <= tol + EPS:
        return "same"
    if abs(r / 2 - 1) <= tol + EPS or abs(2 * r - 1) <= tol + EPS:
        return "octave"
    if abs(r / 1.5 - 1) <= tol + EPS or abs(1.5 * r - 1) <= tol + EPS:
        return "third"
    return "different"


def octave_factor(value: float, base: float, tol: float) -> float | None:
    """``m`` with ``value ≈ m·base`` for ``m ∈ {½, 1, 2}`` within ``tol``; ``None`` if no such ``m``."""
    if not (_valid_bpm(value) and _valid_bpm(base)):
        return None
    for m in (1.0, 2.0, 0.5):
        if abs(value / (m * base) - 1) <= tol + EPS:
            return m
    return None


def meta_agrees(x: float | None, meta: float | None, rel_tol: float, abs_bpm: float) -> bool:
    """Wave 1 clarification: metadata agrees with an estimator within ``rel_tol`` or ``±abs_bpm``."""
    if not (_valid_bpm(x) and _valid_bpm(meta)):
        return False
    return abs(x - meta) <= max(rel_tol * meta, abs_bpm) + EPS


def shown_bpm(x: float, round_tol: float) -> float:
    """The number a clip name shows: an integer if within ``round_tol`` of one (inclusive), else 1 decimal."""
    r = round(x)
    if abs(x - r) <= round_tol + EPS:
        return float(r)
    return float(f"{x:.1f}")


def key_rel(a: Key | None, b: Key | None) -> KeyRel:
    """``same`` / ``relative`` / ``parallel`` / ``fifth`` / ``other`` (None on either side is ``other``)."""
    if a is None or b is None:
        return "other"
    if a == b:
        return "same"
    if a.relative() == b:
        return "relative"
    if a.tonic == b.tonic:
        return "parallel"
    if a.mode == b.mode and (a.tonic - b.tonic) % 12 in (5, 7):
        return "fifth"
    return "other"
