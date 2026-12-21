"""Essentia ``RhythmExtractor2013(method="multifeature")`` (spec §4.2 ``t_es``, ``c_es``).

Only ``ticks`` and ``confidence`` are used. The quantized ``bpm`` output (histogram bins,
e.g. 172.27 for a 174 click) is discarded; ``t_es`` is the LS fit over the ticks, done by the caller.
"""

from __future__ import annotations

import numpy as np

SR = 44100


def rhythm(y44k: np.ndarray) -> tuple[np.ndarray, float]:
    """Mono float32 at 44100 Hz -> (ticks in seconds, confidence in [0, 5.32])."""
    import essentia.standard as es

    _bpm, ticks, confidence, _estimates, _intervals = es.RhythmExtractor2013(method="multifeature")(
        np.ascontiguousarray(y44k, dtype=np.float32)
    )
    return np.asarray(ticks, dtype=np.float64), float(confidence)
