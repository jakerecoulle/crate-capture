"""Pure scoring (F5): fusion, levels, names, warp markers and audit sampling.

Entry points: :func:`score` (``signals/1`` -> ``result/1``) and :func:`failure_result` (T17/m5).
The rules are documented in ``docs/confidence.md``; constants live in ``crate_capture/thresholds.toml``.
"""

from .rules import REASONS
from .score import COLORS, ScoreContext, SignalsError, TrackInfo, failure_result, score
from .thresholds import Thresholds, ThresholdsError, load_thresholds, parse_thresholds

__all__ = [
    "COLORS",
    "REASONS",
    "ScoreContext",
    "SignalsError",
    "Thresholds",
    "ThresholdsError",
    "TrackInfo",
    "failure_result",
    "load_thresholds",
    "parse_thresholds",
    "score",
]
