"""Downbeat signals and the warp anchor (spec §4.2 "Downbeat", "Anchor"). Pure numpy.

All times are seconds from the start of ``clip.wav`` (wave 1 clarification); beats before the
clip start are negative and never become the anchor.

The green rule is duplicated here from §4.4 (F5 owns the level) because ``anchor_s`` and
``beats_per_bar`` depend on it. Keep the constants equal to ``thresholds.toml [downbeat]``.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass

import numpy as np

N_MIN = 3
SPACING_SHARE_MIN = 0.8
BAR_MODES = (3, 4)
DEFAULT_BEATS_PER_BAR = 4


@dataclass(frozen=True)
class DownbeatSignals:
    n: int
    spacing_mode: int | None
    spacing_share: float | None
    anchor_s: float | None
    beats_per_bar: int
    green: bool

    def as_dict(self) -> dict:
        return {
            "n": self.n,
            "spacing_mode": self.spacing_mode,
            "spacing_share": self.spacing_share,
            "anchor_s": self.anchor_s,
            "beats_per_bar": self.beats_per_bar,
        }


def nearest_beat_indices(beats: np.ndarray, downbeats: np.ndarray) -> np.ndarray:
    """Index of the nearest beat for each downbeat; an exact tie goes to the earlier beat."""
    b = np.asarray(beats, dtype=np.float64)
    d = np.asarray(downbeats, dtype=np.float64)
    if len(b) == 0 or len(d) == 0:
        return np.zeros(0, dtype=int)
    right = np.clip(np.searchsorted(b, d, side="left"), 0, len(b) - 1)
    left = np.clip(right - 1, 0, len(b) - 1)
    pick_left = np.abs(d - b[left]) <= np.abs(b[right] - d)
    return np.where(pick_left, left, right).astype(int)


def spacing_stats(indices: np.ndarray) -> tuple[int | None, float | None]:
    """Mode of the beat-index spacing between consecutive downbeats (tie -> smaller) and its share."""
    idx = np.unique(np.asarray(indices, dtype=int))
    spacing = np.diff(idx)
    if len(spacing) == 0:
        return None, None
    counts = Counter(int(s) for s in spacing)
    best = max(counts.values())
    mode = min(s for s, c in counts.items() if c == best)
    return mode, best / len(spacing)


def downbeat_green(n: int, mode: int | None, share: float | None) -> bool:
    return n >= N_MIN and mode in BAR_MODES and share is not None and share >= SPACING_SHARE_MIN


def downbeat_signals(beats_clip: np.ndarray, downbeats_clip: np.ndarray) -> DownbeatSignals:
    beats = np.sort(np.asarray(beats_clip, dtype=np.float64))
    downs = np.sort(np.asarray(downbeats_clip, dtype=np.float64))
    mode, share = spacing_stats(nearest_beat_indices(beats, downs))
    green = downbeat_green(len(downs), mode, share)
    source = downs if green else beats
    ahead = source[source >= 0.0]
    anchor = float(ahead[0]) if len(ahead) else None
    return DownbeatSignals(
        n=len(downs),
        spacing_mode=mode,
        spacing_share=share,
        anchor_s=anchor,
        beats_per_bar=mode if green and mode is not None else DEFAULT_BEATS_PER_BAR,
        green=green,
    )
