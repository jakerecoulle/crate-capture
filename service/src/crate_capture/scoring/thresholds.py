"""Scoring constants from ``thresholds.toml`` (spec §4.4).

Strict by design (R1): a missing, unknown or mistyped key raises :class:`ThresholdsError` at load time.
A missing ``drift_max`` must never silently become "anything goes".

This is the only scoring module that reads a file; everything else in ``scoring`` is pure.
"""

from __future__ import annotations

import dataclasses
import math
import tomllib
from dataclasses import dataclass
from importlib import resources
from pathlib import Path
from typing import Any, get_type_hints


class ThresholdsError(ValueError):
    """``thresholds.toml`` is missing a key, has an unknown key or a value of the wrong type."""


@dataclass(frozen=True)
class BpmThresholds:
    rel_tol: float
    meta_rel_tol: float
    meta_abs_bpm: float
    active_green_s: float
    active_red_s: float
    n_beats_green: int
    c_es_min: float
    drift_max: float
    drift_red: float
    phase_jumps_max: int
    playback_rate_tol: float
    candidate_unique_tol: float
    octave_risk_low: float
    octave_risk_high: float


@dataclass(frozen=True)
class KeyThresholds:
    margin_min: float
    margin_red: float
    vote_min: float


@dataclass(frozen=True)
class DownbeatThresholds:
    n_min: int
    spacing_share_min: float
    spacing_modes: tuple[int, ...]


@dataclass(frozen=True)
class SystemThresholds:
    silent_active_s: float


@dataclass(frozen=True)
class NamingThresholds:
    round_tol: float
    track_name_max: int


@dataclass(frozen=True)
class AuditThresholds:
    modulus: int


@dataclass(frozen=True)
class EstimatorBpmParams:
    bpm_min: float
    bpm_max: float


@dataclass(frozen=True)
class EstimatorKeyParams:
    window_s: float
    hop_s: float
    window_min_active: float


@dataclass(frozen=True)
class EstimatorParams:
    """F4's knobs (``[estimators.*]``), read by ``estimators/params.py``. Not scoring rules; they are here
    so the strict loader knows every key of the one shared file (F4/F5 follow-up, ruling A18)."""

    bpm: EstimatorBpmParams
    key: EstimatorKeyParams


@dataclass(frozen=True)
class Thresholds:
    version: str
    calibrated: bool
    bpm: BpmThresholds
    key: KeyThresholds
    downbeat: DownbeatThresholds
    system: SystemThresholds
    naming: NamingThresholds
    audit: AuditThresholds
    estimators: EstimatorParams

    @property
    def calibrating(self) -> bool:
        """Spec §4.5: ``calibrating = not thresholds.calibrated``."""
        return not self.calibrated


def _coerce(path: str, typ: Any, value: Any) -> Any:
    if dataclasses.is_dataclass(typ):
        if not isinstance(value, dict):
            raise ThresholdsError(f"{path}: expected a table")
        return _build(typ, value, path)
    if typ is bool:
        if not isinstance(value, bool):
            raise ThresholdsError(f"{path}: expected a boolean, got {value!r}")
        return value
    if typ is int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ThresholdsError(f"{path}: expected an integer, got {value!r}")
        return value
    if typ is float:
        if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
            raise ThresholdsError(f"{path}: expected a finite number, got {value!r}")
        return float(value)
    if typ is str:
        if not isinstance(value, str) or not value:
            raise ThresholdsError(f"{path}: expected a non-empty string, got {value!r}")
        return value
    if typ == tuple[int, ...]:
        if not isinstance(value, list) or not all(
            isinstance(v, int) and not isinstance(v, bool) for v in value
        ):
            raise ThresholdsError(f"{path}: expected a list of integers, got {value!r}")
        return tuple(value)
    raise ThresholdsError(f"{path}: unsupported type {typ!r}")  # pragma: no cover


def _build(cls: type, table: dict[str, Any], prefix: str) -> Any:
    hints = get_type_hints(cls)
    names = [f.name for f in dataclasses.fields(cls)]
    missing = [n for n in names if n not in table]
    unknown = sorted(set(table) - set(names))
    if missing:
        raise ThresholdsError(f"{prefix or 'thresholds'}: missing key(s) {missing}")
    if unknown:
        raise ThresholdsError(f"{prefix or 'thresholds'}: unknown key(s) {unknown}")
    kwargs = {n: _coerce(f"{prefix}.{n}" if prefix else n, hints[n], table[n]) for n in names}
    return cls(**kwargs)


def parse_thresholds(text: str) -> Thresholds:
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise ThresholdsError(f"thresholds.toml: {exc}") from exc
    return _build(Thresholds, data, "")


def default_path() -> Path:
    return Path(str(resources.files("crate_capture") / "thresholds.toml"))


def load_thresholds(path: str | Path | None = None) -> Thresholds:
    """Load ``path`` (default: the packaged ``crate_capture/thresholds.toml``)."""
    p = Path(path) if path is not None else default_path()
    return parse_thresholds(p.read_text(encoding="utf-8"))
