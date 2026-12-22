"""``signals/1`` + context -> ``result/1`` (the R1 engine). Pure: no clock, no I/O, no randomness."""

from __future__ import annotations

import copy
import dataclasses
import math
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from .. import __version__, contracts
from .audit import is_audit
from .fuse import BpmFusion, KeyFusion, fuse_bpm, fuse_key
from .keys import Key, parse_key
from .naming import (
    bpm_part,
    clip_name,
    failed_existing_clip_name,
    failed_new_clip_name,
    key_part,
    octave_bpm_part,
    track_name,
)
from .rules import (
    CALLER_SYSTEM_REASONS,
    REASONS,
    DimensionResult,
    bpm_level,
    downbeat_level,
    key_level,
    system_level,
    worst,
)
from .thresholds import Thresholds
from .warp import NO_WARP, grid_fit, octave_only, octave_pair, warp_for, with_region

COLORS: dict[str, int] = {"green": 0x3DC300, "yellow": 0xFFE600, "red": 0xFF3636}
"""docs/contract.md colours. Live snaps them to its palette (F2 records the indices)."""


class SignalsError(ValueError):
    """The signals dict is not a valid, finite ``signals/1`` (never scored, never defaulted: R1)."""


@dataclass(frozen=True)
class TrackInfo:
    artist: str | None = None
    title: str | None = None
    youtube_id: str | None = None
    hhmm: str | None = None  # local wall-clock "HH:MM" of the capture, formatted by the caller
    confirmed: bool = False
    """Artist/title confirmed by Samplette for the same video (the only reliable song info in the MVP)."""


@dataclass(frozen=True)
class ScoreContext:
    clip_len_s: float
    """Length of the file Live loads (``clip.wav``, the exact region), seconds."""
    capture_id: str | None = None
    track: TrackInfo = field(default_factory=TrackInfo)
    system_reasons: tuple[str, ...] = ()
    """Caller-known system codes, e.g. ``CAPTURE_DROPOUTS`` from F7 or ``UNSAVED_CLIP`` from F12."""
    segment: Mapping[str, Any] | None = None
    analyzer_version: Mapping[str, Any] = field(default_factory=dict)
    include_signals: bool = True
    key_enabled: bool = True
    """``features.key`` (M1). Off: key is still computed and reported (``key.enabled = false``) but never in
    the clip level, the name or the payload reasons. The pure default stays on (golden gate); the service
    passes its config value (MVP: off)."""
    crop: bool = True
    """M1 grid fit: crop a BPM-green clip to whole bars from the first downbeat, looped."""
    prefer_pow2: bool = True
    track_from_clip: bool = False
    """M1 Live run: with no reliable song info the track is named like the clip (``120 BPM?``), never a
    placeholder. Off in the pure default (F5 names); the service turns it on."""
    octave_crop: bool = False
    """M1 leader ruling: crop an octave-only-ambiguous BPM on the lower octave (even bars), name it
    ``90 BPM (or 180)``. Off in the pure default (golden, F5 names); the service turns it on."""
    """M1: the bar count is rounded down to a power of two (1, 2, 4, 8, 16, ...)."""


def _check_finite(obj: Any, path: str = "signals") -> None:
    if isinstance(obj, float) and not math.isfinite(obj):
        raise SignalsError(f"{path}: non-finite number {obj!r}")
    if isinstance(obj, dict):
        for k, v in obj.items():
            _check_finite(v, f"{path}.{k}")
    elif isinstance(obj, list | tuple):
        for i, v in enumerate(obj):
            _check_finite(v, f"{path}[{i}]")


def check_signals(signals: Any) -> None:
    if not isinstance(signals, dict):
        raise SignalsError("signals: expected an object")
    _check_finite(signals)
    problems = contracts.errors("signals", signals)
    if problems:
        raise SignalsError("signals/1 invalid: " + "; ".join(problems))


def _key_at(top: list, i: int) -> Key | None:
    return parse_key(top[i][0]) if len(top) > i else None


def _analyzer_version(ctx: ScoreContext, th: Thresholds) -> dict:
    av = {"service": __version__, **dict(ctx.analyzer_version)}
    av["thresholds"] = th.version
    return av


def _check_caller_reasons(codes: tuple[str, ...]) -> None:
    bad = [c for c in codes if c not in CALLER_SYSTEM_REASONS]
    if bad:
        raise ValueError(f"not a caller system reason: {bad}")


def _anchor(sig: dict, downbeat_green: bool) -> float | None:
    """Downbeat green: the first downbeat (``signals.downbeat.anchor_s``). Else (or if that is missing) the
    first beat >= 0 (T7), else F4's anchor."""
    db_anchor = sig["downbeat"].get("anchor_s")
    if downbeat_green and db_anchor is not None:
        return db_anchor
    beats = [b for b in sig.get("beats_clip_s") or [] if b >= 0]
    if beats:
        return min(beats)
    return db_anchor


def _bpm_dict(f: BpmFusion, d: DimensionResult) -> dict:
    return {
        "value": None if f.value is None else round(f.value, 6),
        "source": f.source,
        "warp_bpm": None if f.warp_bpm is None else round(f.warp_bpm, 6),
        "candidates": [round(c, 6) for c in f.candidates],
        **d.as_dict(),
    }


def _track_name(ctx: ScoreContext, th: Thresholds, clip: str) -> str:
    t = ctx.track
    if ctx.track_from_clip and not (t.confirmed and (t.artist or t.title)):
        return clip  # M1: no reliable song info -> the track is named like the clip, never a placeholder
    return track_name(
        artist=t.artist, title=t.title, youtube_id=t.youtube_id, hhmm=t.hhmm, max_len=th.naming.track_name_max
    )


def _key_dict(f: KeyFusion, d: DimensionResult) -> dict:
    v = f.value
    return {
        "value": v.name if v else None,
        "tonic": v.tonic if v else None,
        "mode": v.mode if v else None,
        "source": f.source,
        "candidates": [k.name for k in f.candidates],
        **d.as_dict(),
    }


def score(signals: dict, ctx: ScoreContext, th: Thresholds, *, validate: bool = True) -> dict:
    try:
        return _score(signals, ctx, th, validate=validate)
    except (KeyError, TypeError, IndexError, AttributeError) as exc:
        # a structurally broken dict with validate=False (assurance C6): a typed error, never a level
        raise SignalsError(f"signals/1 malformed: {exc!r}") from exc


def _score(signals: dict, ctx: ScoreContext, th: Thresholds, *, validate: bool) -> dict:
    """Score one analysis.

    NaN or infinity anywhere in the signals gives a red ``INVALID_SIGNALS`` result, whatever ``validate`` says
    (leader ruling). Other schema violations raise :class:`SignalsError` when ``validate`` is on.
    """
    if not isinstance(signals, dict):
        raise SignalsError("signals: expected an object")
    _check_caller_reasons(tuple(ctx.system_reasons))
    try:
        _check_finite(signals)
        _check_finite(ctx.clip_len_s, "ctx.clip_len_s")
        _check_finite(dict(ctx.segment) if ctx.segment is not None else None, "ctx.segment")
    except SignalsError:
        # every numeric input, not only the signals (re-review): no NaN/inf reaches a level or the result
        return failure_result("INVALID_SIGNALS", dataclasses.replace(ctx, segment=None), th)
    if validate:
        check_signals(signals)
    sig = copy.deepcopy(signals)
    health = sig["health"]
    rate = health.get("playback_rate")
    active = float(sig["active_s"])

    # fusion
    bf = fuse_bpm(sig["t_bt"], sig["t_es"], sig["t_meta"], th.bpm, th.naming.round_tol)
    top = sig.get("sk_top") or []
    es_key = sig.get("es_key")
    kf = fuse_key(
        _key_at(top, 0),
        _key_at(top, 1),
        parse_key(es_key[0]) if es_key else None,
        parse_key(sig.get("k_meta")),
    )

    db = sig["downbeat"]
    db_d = downbeat_level(db["n"], db["spacing_mode"], db["spacing_share"], th)

    # warp: built from the measured beat grid A, rescaled by the octave factor m only (C2, M4)
    db_green = db_d.level == "green"
    anchor = _anchor(sig, db_green)
    if anchor is None and bf.a is not None:
        anchor = 0.0
    drift = sig["drift"]
    warp = warp_for(
        a=bf.a,
        m=bf.m,
        anchor_s=anchor,
        clip_len_s=ctx.clip_len_s,
        drift_severe=drift is not None and drift > th.bpm.drift_red,
        beats=sig.get("beats_clip_s"),
    )

    # levels
    bpm_d = bpm_level(
        bf,
        active_s=active,
        n_beats=sig["n_beats"],
        c_es=sig["c_es"],
        drift=sig["drift"],
        phase_jumps=sig["phase_jumps"],
        playback_rate=rate,
        th=th,
        warp_none=warp["mode"] == "none",  # leader ruling: no warp is never green (Live would guess)
    )
    n_windows = sig.get("sk_windows", sig.get("n_windows"))  # F4 emits sk_windows (assurance C5)
    key_d = key_level(
        kf,
        active_s=active,
        sk_margin=sig["sk_margin"],
        sk_vote=sig["sk_vote"],
        single_window=isinstance(n_windows, int) and n_windows <= 1,
        playback_rate=rate,
        th=th,
    )
    sys_codes: list[str] = []
    if health.get("region_spans_tracks"):
        sys_codes.append("REGION_SPANS_TRACKS")
    if active < th.system.silent_active_s:
        sys_codes.append("SILENT_INPUT")
    if health.get("dropped_quanta", 0) > 0:
        sys_codes.append("CAPTURE_DROPOUTS")
    if health.get("timeline_present") is False:
        sys_codes.append("TIMELINE_MISSING")
    sys_codes += list(ctx.system_reasons)
    sys_d = system_level(sys_codes)

    if ctx.key_enabled:
        level = worst(bpm_d.level, key_d.level, db_d.level, sys_d.level)
    else:
        level = worst(bpm_d.level, db_d.level, sys_d.level)

    # M1 grid fit: only a green BPM is cropped and looped (R1: never cut on a doubtful grid)
    # Leader ruling (M1): an octave-only doubt (90 vs 180) crops on the LOWER octave's bars with an even
    # bar count (valid under both readings); the device warps at the octave nearest the set tempo; the clip
    # stays yellow and is named "90 BPM (or 180)". Any other BPM doubt: no crop.
    crop = None
    octave = None
    bpb_raw = sig["downbeat"].get("beats_per_bar") if db_green else None
    bpb = bpb_raw if isinstance(bpb_raw, int) and bpb_raw in (3, 4) else 4
    can_fit = ctx.crop and warp["mode"] == "markers" and anchor is not None and bf.warp_bpm
    if can_fit and bpm_d.level == "green":
        crop = grid_fit(
            warp_bpm=bf.warp_bpm,
            anchor_s=anchor,
            clip_len_s=ctx.clip_len_s,
            beats_per_bar=bpb,
            prefer_pow2=ctx.prefer_pow2,
        )
    elif can_fit and ctx.octave_crop and octave_only(bpm_d) and octave_pair(bf, th.bpm.rel_tol):
        low, high = octave_pair(bf, th.bpm.rel_tol)
        octave = (low, high)
        crop = grid_fit(
            warp_bpm=low,
            anchor_s=anchor,
            clip_len_s=ctx.clip_len_s,
            beats_per_bar=bpb,
            prefer_pow2=ctx.prefer_pow2,
            even=True,
        )
        # the markers are written at the lower tempo; the device may double them (set tempo)
        f = low / bf.warp_bpm
        warp = {
            **warp,
            "markers": [{**m, "beat_time": round(m["beat_time"] * f, 6)} for m in warp["markers"]],
        }
    if octave is not None:
        warp = with_region(warp, crop=crop, warp_bpm=octave[0], octave=octave, beats_per_bar=bpb)
    else:
        warp = with_region(warp, crop=crop, warp_bpm=bf.warp_bpm, beats_per_bar=bpb)

    # names
    bp = bpm_part(
        bf,
        bpm_green=bpm_d.level == "green",
        downbeat_green=db_green,
        rel_tol=th.bpm.rel_tol,
        round_tol=th.naming.round_tol,
    )
    if octave is not None:
        bp = octave_bpm_part(*octave, downbeat_green=db_green, round_tol=th.naming.round_tol)
    kp = key_part(kf, key_green=key_d.level == "green") if ctx.key_enabled else None
    name = clip_name(bp, kp, clip_green=level == "green", system_red=sys_d.level == "red")

    calibrating = th.calibrating
    result = {
        "schema": "result/1",
        "analyzer_version": _analyzer_version(ctx, th),
        "segment": dict(ctx.segment) if ctx.segment is not None else None,
        "bpm": _bpm_dict(bf, bpm_d),
        "key": {**_key_dict(kf, key_d), "enabled": ctx.key_enabled},
        "downbeat": {**db_d.as_dict(), "anchor_s": None if anchor is None else round(anchor, 6)},
        "system": sys_d.as_dict(),
        "level": level,
        "calibrating": calibrating,
        "audit": is_audit(level, calibrating, ctx.capture_id, th.audit.modulus),
        "display": {
            "track_name": _track_name(ctx, th, name),
            "clip_name": name,
            "color_rgb": COLORS[level],
        },
        "warp": warp,
    }
    if ctx.include_signals:
        result["signals"] = sig
    return result


def failure_result(
    reason: str,
    ctx: ScoreContext,
    th: Thresholds,
    *,
    original_clip_name: str | None = None,
) -> dict:
    """A red result with no values and no warp (T17, m5, SILENT_CAPTURE).

    New capture: clip named ``?? BPM · ?? key !``. Existing Live clip (``original_clip_name`` given): only a
    ``? `` prefix on its current name.
    """
    if (
        reason not in REASONS
        or REASONS[reason].dimensions != ("system",)
        or REASONS[reason].severity("system") != "red"
    ):
        raise ValueError(f"failure_result needs a red system reason, got {reason!r}")
    _check_caller_reasons(tuple(ctx.system_reasons))
    sys_d = system_level([reason, *ctx.system_reasons])
    name = (
        failed_new_clip_name(key_enabled=ctx.key_enabled)
        if original_clip_name is None
        else failed_existing_clip_name(original_clip_name)
    )
    return {
        "schema": "result/1",
        "analyzer_version": _analyzer_version(ctx, th),
        "segment": dict(ctx.segment) if ctx.segment is not None else None,
        "bpm": {
            "value": None,
            "source": "none",
            "warp_bpm": None,
            "candidates": [],
            "level": "red",
            "reasons": ["NO_BEATS", "WARP_UNAVAILABLE"],
        },
        "key": {
            "value": None,
            "tonic": None,
            "mode": None,
            "source": "none",
            "candidates": [],
            "level": "red",
            "reasons": ["KEY_FAILED"],
            "enabled": ctx.key_enabled,
        },
        "downbeat": {"level": "yellow", "reasons": ["DOWNBEAT_UNRELIABLE"], "anchor_s": None},
        "system": sys_d.as_dict(),
        "level": "red",
        "calibrating": th.calibrating,
        "audit": False,
        "display": {
            "track_name": _track_name(ctx, th, name),
            "clip_name": name,
            "color_rgb": COLORS["red"],
        },
        "warp": dict(NO_WARP),
        "signals": None,
    }
