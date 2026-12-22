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
from dataclasses import dataclass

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


# --- M1 grid fit: crop to whole bars from the first downbeat --------------------------------------------

_FIT_EPS_S = 1e-6  # a region that is whole bars to the microsecond still counts as that many bars


def pow2_floor(k: int) -> int:
    """Largest power of two <= ``k`` (``k >= 1``)."""
    return 1 << (int(k).bit_length() - 1)


@dataclass(frozen=True)
class GridFit:
    bars: int
    beats_per_bar: int
    end_beat: float
    """Loop/end marker, in the clip's beat time (beat 0 = the anchor)."""
    end_s: float
    """Where ``end_beat`` sits in ``clip.wav`` (seconds)."""


def grid_fit(
    *,
    warp_bpm: float,
    anchor_s: float,
    clip_len_s: float,
    beats_per_bar: int,
    prefer_pow2: bool = True,
    even: bool = False,
) -> GridFit | None:
    """Whole bars from the anchor that fit in the audio. ``None`` if not even one bar fits.

    ``kmax = floor((clip_len − anchor) / bar)``; with ``prefer_pow2`` the count is the largest power of two
    ``<= kmax`` (1, 2, 4, 8, 16, ...), else ``kmax``. The end never passes the end of the audio.
    """
    if not (warp_bpm > 0) or beats_per_bar < 1 or not (clip_len_s > anchor_s >= 0):
        return None
    bar_s = beats_per_bar * 60.0 / warp_bpm
    kmax = math.floor((clip_len_s - anchor_s + _FIT_EPS_S) / bar_s)
    if kmax < 1:
        return None
    bars = pow2_floor(kmax) if prefer_pow2 else kmax
    if even:
        # octave doubt: N lower-octave bars = 2N upper-octave bars; an even N keeps bar lines valid both ways
        bars -= bars % 2
        if bars < 2:
            return None
    end_s = min(anchor_s + bars * bar_s, clip_len_s)
    return GridFit(bars=bars, beats_per_bar=beats_per_bar, end_beat=float(bars * beats_per_bar), end_s=end_s)


def _beat_at_sample_zero(markers: Sequence[dict]) -> float:
    """The beat time of the file's first sample, extrapolated along the first warp segment (<= first beat)."""
    m0, m1 = markers[0], markers[1]
    slope = (m1["beat_time"] - m0["beat_time"]) / (m1["sample_time"] - m0["sample_time"])
    return m0["beat_time"] - m0["sample_time"] * slope


OCTAVE_ONLY = frozenset({"OCTAVE_AMBIGUOUS", "EST_OCTAVE", "META_OCTAVE"})
"""BPM reasons that only say "it may be the double or the half" (leader ruling, M1)."""


def octave_only(bpm_dim) -> bool:  # noqa: ANN001 - a rules.DimensionResult
    return bpm_dim.level == "yellow" and bool(bpm_dim.reasons) and set(bpm_dim.reasons) <= OCTAVE_ONLY


def octave_pair(f, rel_tol: float) -> tuple[float, float] | None:  # noqa: ANN001 - a fuse.BpmFusion
    """(lower, upper) octave, both EXACT multiples of the beat-grid tempo ``W = m·A`` (review B1): the other
    estimator only says which way the octave doubt points (above or below W), never the tempo itself.

    ``None`` (no crop) if any candidate is neither the same as W nor an octave of it within ``rel_tol``.
    """
    from .agree import bpm_rel

    w = f.warp_bpm
    if not w or not f.a:
        return None
    rels = [(c, bpm_rel(c, w, rel_tol)) for c in f.candidates]
    if any(r not in ("same", "octave") for _, r in rels):
        return None
    alt = None if f.shown_in_band else next((c for c, r in rels if r == "octave"), None)
    low = w if alt is None or alt > w else w / 2  # x1 or x0.5 of the grid, never the candidate's value
    return round(low, 6), round(2 * low, 6)


def with_region(
    warp: dict,
    *,
    crop: GridFit | None,
    warp_bpm: float | None,
    octave: tuple[float, float] | None = None,
    beats_per_bar: int = 4,
) -> dict:
    """Add ``warp.region`` (M1). ``crop`` is only passed when BPM is green (R1: never cut on a doubtful grid).

    - crop: markers ``(0, anchor)``, ``(end_beat, end_s)`` and the clip-end marker; looping on, start 0,
      end ``end_beat``.
    - no crop, markers: looping off, the full file (start = beat of sample 0, end = last marker). Markers are
      renumbered by whole bars so that start is >= 0 (Live refuses a negative start marker).
    - no warp: ``{"mode": "none"}`` unchanged (the device turns looping off; the unwarped region is the file).
    """
    out = dict(warp)
    if out.get("mode") != "markers":
        return out  # no warp: unchanged; the device always turns looping off for it (plan.mjs)
    markers = [dict(x) for x in out["markers"]]
    if crop is not None and warp_bpm:
        last = markers[-1]
        gap = max(MIN_GAP_BEATS * 60.0 / warp_bpm, MIN_GAP_S)
        mid = _marker(crop.end_beat, crop.end_s)
        if last["sample_time"] - mid["sample_time"] >= gap and mid["beat_time"] > markers[0]["beat_time"]:
            markers = [markers[0], mid, *markers[1:]]
        out["markers"] = markers
        out["region"] = {
            "looping": True,
            "cropped": True,
            "start_beat": 0.0,
            "end_beat": round(crop.end_beat, _ROUND),
            "bars": crop.bars,
            "beats_per_bar": crop.beats_per_bar,
        }
        if octave is not None:
            out["region"]["octave"] = {"low": octave[0], "high": octave[1]}
        return out
    # Live refuses a negative start marker (Live run 2026-12-22: WARP_FAILED, start_marker 0 want -0.45).
    # Renumber: the anchor moves to the first whole-bar beat that puts the file start at beat >= 0, so the
    # bar lines stay on the downbeat and nothing is cut.
    b0 = _beat_at_sample_zero(markers)
    shift = beats_per_bar * math.ceil(round(-b0, _ROUND) / beats_per_bar) if b0 < 0 else 0
    if shift:
        markers = [_marker(m["beat_time"] + shift, m["sample_time"]) for m in markers]
        out["markers"] = markers
    out["region"] = {
        "looping": False,
        "cropped": False,
        "start_beat": round(max(0.0, b0 + shift), _ROUND),
        "end_beat": markers[-1]["beat_time"],
    }
    if octave is not None:  # uncut, but the device still warps at the octave nearest the set (review S7)
        out["region"]["octave"] = {"low": octave[0], "high": octave[1]}
    return out
