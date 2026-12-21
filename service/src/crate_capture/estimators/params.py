"""F4 estimator knobs. Defaults here; ``thresholds.toml`` overrides any key it defines.

Read keys: ``[estimators.bpm] bpm_min bpm_max``, ``[estimators.key] window_s hop_s window_min_active``
(namespaced so F5's strict loader knows them; F11 ruling A18).
"""

from __future__ import annotations

import tomllib
from functools import cache
from pathlib import Path

THRESHOLDS = Path(__file__).resolve().parents[1] / "thresholds.toml"

DEFAULTS: dict[str, dict[str, float]] = {
    "bpm": {"bpm_min": 20.0, "bpm_max": 400.0},
    # window_min_active: share of a window's 50 ms frames above -50 dBFS needed for it to vote
    "key": {"window_s": 20.0, "hop_s": 10.0, "window_min_active": 0.5},
}


@cache
def params(path: Path = THRESHOLDS) -> dict[str, dict[str, float]]:
    out = {k: dict(v) for k, v in DEFAULTS.items()}
    if path.is_file():
        data = tomllib.loads(path.read_text()).get("estimators", {})
        for section, keys in out.items():
            for k in keys:
                if k in data.get(section, {}):
                    keys[k] = float(data[section][k])
    return out


def get(section: str, key: str) -> float:
    return params()[section][key]
