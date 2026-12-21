"""Warp markers (spec §4.5, S2 results). Times are seconds from the start of ``clip.wav`` (the exact region).

Invariant (T12/W03): the tempo between the first and last marker is exactly ``warp_bpm = m·A``, which is
the tempo the clip name shows.
"""

from __future__ import annotations

import math
from collections.abc import Sequence

NO_WARP: dict = {"mode": "none"}
_ROUND = 6  # 1 µs; readback tolerance is 2 ms


def _marker(beat_time: float, sample_time: float) -> dict:
    return {"beat_time": round(beat_time, _ROUND), "sample_time": round(sample_time, _ROUND)}


def grid_markers(*, a: float, m: float, anchor_s: float, clip_len_s: float, beats_per_bar: int) -> list[dict]:
    """Two markers: ``(0, anchor)`` and ``(bpb·k·m, anchor + k·bar)``, ``k`` = whole bars that fit (≥ 1).

    If the clip is shorter than the anchor plus one bar: ``(m, anchor + P)`` (one beat).
    ``P = 60/A`` is the least-squares beat period (F4: ``t_bt = 60/slope``), so ``anchor + k·bar`` is the
    LS fit's prediction for the beat ``k`` bars after the anchor.
    """
    p = 60.0 / a
    bar = beats_per_bar * p
    avail = clip_len_s - anchor_s
    first = _marker(0.0, anchor_s)
    if avail + 1e-9 < bar:
        return [first, _marker(m, anchor_s + p)]
    k = max(1, math.floor(avail / bar + 1e-9))
    return [first, _marker(beats_per_bar * k * m, anchor_s + k * bar)]


def per_beat_markers(*, m: float, anchor_s: float, beats: Sequence[float], clip_len_s: float) -> list[dict]:
    """DRIFT_SEVERE: one marker per measured beat from the anchor on, ``(j·m, b_j)``."""
    inside = sorted(b for b in beats if 0 <= b <= clip_len_s + 1e-9)
    if not inside:
        return []
    # the beat nearest the anchor is beat 0
    i0 = min(range(len(inside)), key=lambda i: abs(inside[i] - anchor_s))
    return [_marker(j * m, b) for j, b in enumerate(inside[i0:])]


def warp_for(
    *,
    a: float | None,
    m: float | None,
    anchor_s: float | None,
    clip_len_s: float,
    beats_per_bar: int,
    drift_severe: bool = False,
    beats: Sequence[float] | None = None,
) -> dict:
    """The ``result.warp`` object. No tempo -> ``{"mode": "none"}`` (no warp, T17/m5)."""
    if a is None or m is None or anchor_s is None or not (a > 0) or not (clip_len_s > 0):
        return dict(NO_WARP)
    markers: list[dict] = []
    if drift_severe and beats:
        markers = per_beat_markers(m=m, anchor_s=anchor_s, beats=beats, clip_len_s=clip_len_s)
    if len(markers) < 2:
        markers = grid_markers(
            a=a, m=m, anchor_s=anchor_s, clip_len_s=clip_len_s, beats_per_bar=beats_per_bar
        )
    return {"mode": "markers", "clip_mode": "region", "markers": markers}
