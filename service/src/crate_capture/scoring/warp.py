"""Warp markers (spec §4.5, S2 results). Times are seconds from the start of ``clip.wav`` (the exact region).

Live 12.4.16 rule (leader, from the device test): Live keeps a tail marker 1/32 beat after the last marker,
and audio after the last marker plays at Live's own guessed tempo. So the **last marker sits at the end of
clip.wav** (extrapolated at the measured tempo) and the first marker at the first downbeat (the anchor).
No audible audio is ever after the last marker.

Invariant (T12/W03): the tempo between the first and last marker is exactly ``warp_bpm = m·A``, which is
the tempo the clip name shows.
"""

from __future__ import annotations

import math
from collections.abc import Sequence

NO_WARP: dict = {"mode": "none"}
_ROUND = 6  # 1 µs; readback tolerance is 2 ms
MIN_SPAN_S = 0.01  # anchor closer than this (10 ms) to the clip end: no usable warp (F2 readback tol 2 ms)


def _marker(beat_time: float, sample_time: float) -> dict:
    return {"beat_time": round(beat_time, _ROUND), "sample_time": round(sample_time, _ROUND)}


def grid_markers(*, a: float, m: float, anchor_s: float, clip_len_s: float) -> list[dict]:
    """``(0, anchor)`` and ``((clip_len − anchor)·m/P, clip_len)`` with ``P = 60/A``.

    ``P`` is the least-squares beat period (F4: ``t_bt = 60/slope``). The end marker's beat time is the beat
    position of the clip end extrapolated at that tempo (usually fractional), so the effective tempo between
    the two markers is exactly ``m·A``.
    """
    p = 60.0 / a
    return [_marker(0.0, anchor_s), _marker((clip_len_s - anchor_s) / p * m, clip_len_s)]


MIN_GAP_BEATS = 0.25  # kept beats (and the end marker) at least a quarter beat apart
MIN_GAP_S = 0.01  # ... and at least 10 ms (F2 readback matches markers within 2 ms)


def per_beat_markers(
    *, a: float, m: float, anchor_s: float, beats: Sequence[float], clip_len_s: float
) -> list[dict]:
    """DRIFT_SEVERE: ``(0, anchor)``, one marker per measured beat after it ``(j·m, b_j)``, then a final
    marker at the clip end, extrapolated at the last kept beat interval.

    Beats are cleaned first (assurance C2): non-finite values dropped, sorted, and a beat is kept only if it
    is at least ``max(¼ beat, 10 ms)`` after the previous kept one and before the clip end by the same gap.
    Returns ``[]`` when no beat after the anchor survives (the caller then emits no warp: red
    ``WARP_UNAVAILABLE``). Never raises.
    """
    p = 60.0 / a
    gap = max(MIN_GAP_BEATS * p, MIN_GAP_S)
    used = [anchor_s]
    for b in sorted(b for b in beats if isinstance(b, int | float) and math.isfinite(b)):
        if b - used[-1] >= gap and clip_len_s - b >= gap:
            used.append(b)
    if len(used) < 2:
        return []
    last_ibi = used[-1] - used[-2]  # >= gap > 0
    tail = clip_len_s - used[-1]  # >= gap > 0
    out = [_marker(j * m, b) for j, b in enumerate(used)]
    out.append(_marker((len(used) - 1 + tail / last_ibi) * m, clip_len_s))
    return out


def warp_for(
    *,
    a: float | None,
    m: float | None,
    anchor_s: float | None,
    clip_len_s: float,
    drift_severe: bool = False,
    beats: Sequence[float] | None = None,
) -> dict:
    """The ``result.warp`` object. No tempo (or no room after the anchor) -> ``{"mode": "none"}`` (T17/m5)."""
    if a is None or m is None or anchor_s is None or not (a > 0) or not (clip_len_s > 0):
        return dict(NO_WARP)
    if clip_len_s - anchor_s < MIN_SPAN_S:
        return dict(NO_WARP)
    if drift_severe:
        # too few usable measured beats -> no warp (red WARP_UNAVAILABLE), never a guessed grid
        markers = per_beat_markers(a=a, m=m, anchor_s=anchor_s, beats=beats or [], clip_len_s=clip_len_s)
        if len(markers) < 2:
            return dict(NO_WARP)
    else:
        markers = grid_markers(a=a, m=m, anchor_s=anchor_s, clip_len_s=clip_len_s)
    return {"mode": "markers", "clip_mode": "region", "markers": markers}
