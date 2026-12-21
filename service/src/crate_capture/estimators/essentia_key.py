"""Essentia ``KeyExtractor`` (spec §4.2 ``es_key``): ``edma`` is scored; ``temperley`` and ``bgate``
are recorded only.
"""

from __future__ import annotations

import numpy as np

from crate_capture.estimators.keys import key_name

SR = 44100
PROFILES = ("edma", "temperley", "bgate")


def es_keys(y44k: np.ndarray) -> dict[str, tuple[str, float] | None]:
    """Mono float32 at 44100 Hz -> ``{profile: (canonical key, strength) | None}``.

    Strength <= 0 (Essentia's answer on silence is ``A minor, 0.0``) is reported as ``None``.
    """
    import essentia.standard as es

    y = np.ascontiguousarray(y44k, dtype=np.float32)
    out: dict[str, tuple[str, float] | None] = {}
    for profile in PROFILES:
        tonic, scale, strength = es.KeyExtractor(profileType=profile, sampleRate=SR)(y)
        out[profile] = (key_name(tonic, scale), float(strength)) if strength > 0 else None
    return out
