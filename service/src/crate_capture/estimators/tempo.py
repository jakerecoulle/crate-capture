"""Tempo from beat times (spec §4.2). Pure numpy; no models.

BPM is the shared slope of a least-squares fit over all beat pieces, never the median gap:
on a 50 fps grid the median IBI is biased by up to +2.9% (T4).
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

SPLIT_RATIO = 0.35
MIN_PIECE = 4
MIN_BEATS = 8
DRIFT_WINDOW = 8
BPM_MIN = 20.0
BPM_MAX = 400.0


@dataclass(frozen=True)
class Piece:
    beats: np.ndarray  # beat times (s), one piece of a steady grid


@dataclass(frozen=True)
class LsFit:
    period_s: float
    intercepts_s: tuple[float, ...]  # fitted time of beat 0 of each kept piece

    @property
    def bpm(self) -> float:
        return 60.0 / self.period_s


@dataclass(frozen=True)
class TempoSignals:
    n_beats: int
    bpm: float | None
    phase_jumps: int
    drift: float | None
    ibi_cv: float | None
    fit: LsFit | None
    pieces: tuple[Piece, ...]
    implausible: bool = False  # a fit existed but fell outside [bpm_min, bpm_max]; reported as null


def split_pieces(
    beats: np.ndarray, ratio: float = SPLIT_RATIO, min_beats: int = MIN_PIECE
) -> tuple[list[Piece], int]:
    """Split where ``|ibi - median(ibi)| > ratio * median``; drop pieces with < ``min_beats`` beats.

    Returns ``(kept pieces, phase_jumps)`` where ``phase_jumps`` counts the splitting IBIs.
    """
    b = np.asarray(beats, dtype=np.float64)
    if len(b) < 2:
        return ([Piece(b)] if len(b) >= min_beats else []), 0
    ibi = np.diff(b)
    med = float(np.median(ibi))
    cut = np.abs(ibi - med) > ratio * med
    jumps = int(cut.sum())
    pieces: list[Piece] = []
    start = 0
    for i in np.flatnonzero(cut):
        pieces.append(Piece(b[start : i + 1]))
        start = i + 1
    pieces.append(Piece(b[start:]))
    return [p for p in pieces if len(p.beats) >= min_beats], jumps


def ls_fit(pieces: list[Piece]) -> LsFit | None:
    """Fit ``t_ij = a_j + s*i`` (i = index within piece j): one shared slope, one intercept per piece.

    Closed form: ``s = sum_j sum_i (i-ibar_j)(t_ij-tbar_j) / sum_j sum_i (i-ibar_j)^2``.
    """
    num = den = 0.0
    for p in pieces:
        n = len(p.beats)
        if n < 2:
            continue
        i = np.arange(n, dtype=np.float64)
        di = i - i.mean()
        num += float(np.dot(di, p.beats - p.beats.mean()))
        den += float(np.dot(di, di))
    if den <= 0 or num <= 0:
        return None
    s = num / den
    intercepts = tuple(float(p.beats.mean() - s * (len(p.beats) - 1) / 2.0) for p in pieces)
    return LsFit(period_s=s, intercepts_s=intercepts)


def window_bpms(pieces: list[Piece], window: int = DRIFT_WINDOW) -> list[float]:
    """LS BPM of consecutive non-overlapping ``window``-beat windows inside each piece."""
    out: list[float] = []
    for p in pieces:
        for k in range(len(p.beats) // window):
            fit = ls_fit([Piece(p.beats[k * window : (k + 1) * window])])
            if fit is not None:
                out.append(fit.bpm)
    return out


def drift(pieces: list[Piece], window: int = DRIFT_WINDOW) -> float | None:
    """CV (std/mean) of the windowed LS BPM; null (never 0.0) with fewer than 2 windows."""
    w = window_bpms(pieces, window)
    if len(w) < 2:
        return None
    arr = np.asarray(w)
    return float(arr.std() / arr.mean())


def ibi_cv(beats: np.ndarray) -> float | None:
    """Robust IBI spread ``1.4826 * MAD / median``. Recorded, not scored."""
    b = np.asarray(beats, dtype=np.float64)
    if len(b) < 3:
        return None
    ibi = np.diff(b)
    med = float(np.median(ibi))
    if med <= 0:
        return None
    return float(1.4826 * np.median(np.abs(ibi - med)) / med)


def tempo_signals(
    beats: np.ndarray, min_beats: int = MIN_BEATS, bpm_min: float = BPM_MIN, bpm_max: float = BPM_MAX
) -> TempoSignals:
    """Tempo signals. A fit outside ``[bpm_min, bpm_max]`` is garbage (e.g. Essentia ticking at 738 BPM
    over silence): it becomes null with ``implausible = True``, never a number (R1, F4-B09)."""
    b = np.sort(np.asarray(beats, dtype=np.float64))
    pieces, jumps = split_pieces(b)
    fit = ls_fit(pieces) if len(b) >= min_beats else None
    implausible = fit is not None and not (bpm_min <= fit.bpm <= bpm_max)
    if implausible:
        fit = None
    return TempoSignals(
        n_beats=len(b),
        bpm=fit.bpm if fit is not None else None,
        phase_jumps=jumps,
        drift=drift(pieces) if fit is not None else None,
        ibi_cv=ibi_cv(b),
        fit=fit,
        pieces=tuple(pieces),
        implausible=implausible,
    )
