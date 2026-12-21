"""BPM and key fusion (spec §4.3, Amendment M4, Wave 1 clarification on the metadata tolerance).

Fusion decides the *value*; it never decides a level. Levels are in :mod:`rules`.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from .agree import _valid_bpm, bpm_rel, key_rel, meta_agrees, octave_factor, shown_bpm
from .keys import Key
from .thresholds import BpmThresholds

Source = Literal["analysis", "samplette", "none"]


@dataclass(frozen=True)
class BpmFusion:
    t_bt: float | None
    t_es: float | None
    t_meta: float | None
    a: float | None  # A: the beat-grid tempo the warp is built from
    a_from: Literal["bt", "es"] | None
    value: float | None
    source: Source
    m: float | None  # octave factor, warp_bpm = m * A
    warp_bpm: float | None
    candidates: tuple[float, ...]
    runner_up: float | None  # spec: first candidate not `same` as value
    meta_resolved: bool  # M4: metadata agreed with ES (not A) and set the value
    conflict: bool  # M4: ... but the value is not an octave of A -> ESTIMATOR_CONFLICT
    octave_ambiguous: bool = False  # value, warp or shown BPM in the octave-risk band
    shown_in_band: bool = False  # the tempo the name shows is in the band: name suffix = its double


@dataclass(frozen=True)
class KeyFusion:
    sk1: Key | None
    sk2: Key | None
    es: Key | None
    meta: Key | None
    a: Key | None
    a_from: Literal["sk", "es"] | None
    value: Key | None
    source: Source
    candidates: tuple[Key, ...]
    runner_up: Key | None
    meta_resolved: bool  # M4 key: metadata equals es_key (not A) and set the value


def _clean(x: float | None) -> float | None:
    return float(x) if _valid_bpm(x) else None


def unique_at(values: list[float], tol: float) -> tuple[float, ...]:
    out: list[float] = []
    for v in values:
        if not any(abs(v / c - 1) <= tol + 1e-12 for c in out):
            out.append(v)
    return tuple(out)


def first_not_same(candidates: tuple[float, ...], ref: float | None, tol: float) -> float | None:
    if ref is None:
        return None
    for c in candidates:
        if bpm_rel(c, ref, tol) != "same":
            return c
    return None


def fuse_bpm(
    t_bt: float | None,
    t_es: float | None,
    t_meta: float | None,
    th: BpmThresholds,
    round_tol: float = 0.05,
) -> BpmFusion:
    bt, es, meta = _clean(t_bt), _clean(t_es), _clean(t_meta)
    tol = th.rel_tol
    if bt is not None:
        a, a_from = bt, "bt"
    elif es is not None:
        a, a_from = es, "es"
    else:
        a, a_from = None, None

    meta_resolved = conflict = False
    if a is None:
        value, source, m = None, "none", None
    else:
        rel_a = bpm_rel(a, meta, tol) if meta is not None else None
        rel_est = bpm_rel(bt, es, tol) if (bt is not None and es is not None) else None
        estimators_split = rel_est is not None and rel_est != "same"
        if rel_est in ("third", "different") and meta_agrees(bt, meta, th.meta_rel_tol, th.meta_abs_bpm):
            # Leader ruling 2026-12-21: non-octave split, metadata sides with Beat This -> value A (yellow)
            value, source, m = a, "analysis", 1.0
        elif rel_a in ("same", "octave"):
            # §4.3: metadata same or octave of A -> metadata value (charter: octave uses meta, max yellow)
            value, source = meta, "samplette"
            m = octave_factor(meta, a, tol) or 1.0
        elif (
            meta is not None
            and a_from == "bt"
            and estimators_split
            and meta_agrees(es, meta, th.meta_rel_tol, th.meta_abs_bpm)
        ):
            # M4: metadata agrees with ES but not with A -> the agreeing pair's value (the metadata value).
            # The warp rescales the measured beats by an octave factor only; anything else is a conflict.
            value, source, meta_resolved = meta, "samplette", True
            m = octave_factor(meta, a, th.meta_rel_tol)
            if m is None:
                conflict, m = True, 1.0
        else:
            value, source, m = a, "analysis", 1.0

    warp_bpm = m * a if (m is not None and a is not None) else None

    # user rule 2026-12-21 (re-review): the band applies to the fused value, the warp tempo AND the number the
    # clip name shows after rounding (95.04 shows "95"); any of them in [low, high] -> OCTAVE_AMBIGUOUS
    checked = [x for x in (value, warp_bpm) if x is not None]
    if warp_bpm is not None:
        checked.append(shown_bpm(warp_bpm, round_tol))
    in_band = [th.octave_risk_low <= x <= th.octave_risk_high for x in checked]
    ambiguous = any(in_band)
    shown_in_band = warp_bpm is not None and any(in_band[1:])

    raw = [x for x in (value, a, es, meta) if x is not None]
    any_octave = (
        (bt is not None and es is not None and bpm_rel(bt, es, tol) == "octave")
        or (a is not None and meta is not None and bpm_rel(a, meta, tol) == "octave")
        or (m is not None and m != 1.0)
        or ambiguous
    )
    if any_octave and a is not None:
        raw += [2 * a, a / 2]
    candidates = unique_at(raw, th.candidate_unique_tol)
    runner_up = first_not_same(candidates, value, tol)
    return BpmFusion(
        t_bt=bt,
        t_es=es,
        t_meta=meta,
        a=a,
        a_from=a_from,  # type: ignore[arg-type]
        value=value,
        source=source,  # type: ignore[arg-type]
        m=m,
        warp_bpm=warp_bpm,
        candidates=candidates,
        runner_up=runner_up,
        meta_resolved=meta_resolved,
        conflict=conflict,
        octave_ambiguous=ambiguous,
        shown_in_band=shown_in_band,
    )


def fuse_key(sk1: Key | None, sk2: Key | None, es: Key | None, meta: Key | None) -> KeyFusion:
    if sk1 is not None:
        a, a_from = sk1, "sk"
    elif es is not None:
        a, a_from = es, "es"
    else:
        a, a_from = None, None

    meta_resolved = False
    if a is None:
        value, source = None, "none"
    elif meta is not None and key_rel(a, meta) in ("same", "relative"):
        value, source = meta, "samplette"
    elif meta is not None and a_from == "sk" and es is not None and es != sk1 and es == meta:
        # M4 key: metadata equals the edma estimate but not S-KEY -> the agreeing pair (KEY_META_RESOLVED)
        value, source, meta_resolved = meta, "samplette", True
    else:
        value, source = a, "analysis"

    cands: list[Key] = []
    for k in (value, a, es, sk2, meta):
        if k is not None and k not in cands:
            cands.append(k)
    runner_up = next((k for k in cands if k != value), None)
    return KeyFusion(
        sk1=sk1,
        sk2=sk2,
        es=es,
        meta=meta,
        a=a,
        a_from=a_from,  # type: ignore[arg-type]
        value=value,
        source=source,  # type: ignore[arg-type]
        candidates=tuple(cands),
        runner_up=runner_up,
        meta_resolved=meta_resolved,
    )
