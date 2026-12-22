"""Level rules (spec §4.4 with Amendment M4 names).

A dimension is **red** if any red rule fires; otherwise **green** only if **all** green conditions hold;
otherwise **yellow**, with one reason per failed condition. A red dimension lists its red reasons first,
then every failed green condition. The clip level is the worst of BPM, key, downbeat and system.

The reason registry :data:`REASONS` is mirrored by the table in ``docs/confidence.md`` (a test keeps
them equal).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from .agree import bpm_rel, key_rel, meta_agrees
from .fuse import BpmFusion, KeyFusion
from .thresholds import Thresholds

Level = Literal["green", "yellow", "red"]
Severity = Literal["red", "yellow", "info"]
_RANK: dict[str, int] = {"green": 0, "yellow": 1, "red": 2}


@dataclass(frozen=True)
class Reason:
    code: str
    dimensions: tuple[str, ...]
    severities: tuple[Severity, ...]  # one per dimension, same order
    meaning: str

    def severity(self, dimension: str) -> Severity:
        return self.severities[self.dimensions.index(dimension)]


def _r(code: str, dims: str, sev: str, meaning: str) -> tuple[str, Reason]:
    """``sev`` is one severity for every dimension, or a comma list aligned with ``dims``."""
    d = tuple(dims.split(","))
    sv = tuple(sev.split(","))
    sv = sv * len(d) if len(sv) == 1 else sv
    assert len(sv) == len(d), code
    return code, Reason(code, d, sv, meaning)  # type: ignore[arg-type]


REASONS: dict[str, Reason] = dict(
    [
        # shared by BPM and key
        _r("AUDIO_SHORT", "bpm,key", "yellow", "Active audio under 30 s: never green"),
        _r("TOO_SHORT", "bpm,key", "red", "Active audio under 10 s"),
        _r(
            "MODEL_FALLBACK",
            "bpm,key",
            "yellow",
            "One of the two estimators gave nothing (if it was the primary, the other one is used)",
        ),
        _r("META_DISAGREE", "bpm,key", "yellow", "Samplette metadata disagrees with the analysis"),
        _r(
            "EST_DISAGREE",
            "bpm,key",
            "yellow,red",
            "BPM: estimators disagree (not an octave) and metadata agrees with Beat This: value = Beat This. "
            "Key: estimators unrelated and metadata matches neither",
        ),
        _r("PLAYBACK_RATE", "bpm,key", "red", "The tab played at a rate other than 1.0"),
        # BPM
        _r("FEW_BEATS", "bpm", "yellow", "Fewer than 16 beats"),
        _r("EST_OCTAVE", "bpm", "yellow", "Beat This and Essentia differ by x2 or /2"),
        _r(
            "META_RESOLVED",
            "bpm",
            "yellow",
            "Beat This and Essentia are an octave apart; metadata sides with Essentia, sets the value (M4)",
        ),
        _r(
            "ESTIMATOR_CONFLICT",
            "bpm",
            "red",
            "Beat This and Essentia disagree by a non-octave ratio and metadata does not side with Beat This",
        ),
        _r("LOW_BEAT_CONF", "bpm", "yellow", "Essentia beat confidence under 1.5 (or unknown)"),
        _r("TEMPO_DRIFT", "bpm", "yellow", "Tempo drift over 2 % (or unknown)"),
        _r("DRIFT_SEVERE", "bpm", "red", "Tempo drift over 5 %: warp uses one marker per beat"),
        _r("PHASE_JUMPS", "bpm", "yellow", "More than one phase jump in the beat sequence"),
        _r(
            "META_OCTAVE",
            "bpm",
            "yellow",
            "Samplette tempo is an octave of the analysis: Samplette value used",
        ),
        _r("NO_BEATS", "bpm", "red", "No tempo from either estimator"),
        _r(
            "OCTAVE_AMBIGUOUS",
            "bpm",
            "yellow",
            "Tempo in the octave-risk band 70-95 BPM: the double (140-190) is as plausible; name shows it",
        ),
        _r(
            "WARP_UNAVAILABLE",
            "bpm",
            "red",
            "No warp markers (no tempo, anchor at or past the clip end, or empty clip): Live would guess",
        ),
        # key
        _r("EST_RELATIVE", "key", "yellow", "S-KEY and edma give relative keys (e.g. F major / D minor)"),
        _r("EST_PARALLEL", "key", "yellow", "S-KEY and edma give parallel keys (same tonic, other mode)"),
        _r("EST_FIFTH", "key", "yellow", "S-KEY and edma are a fifth apart"),
        _r(
            "KEY_META_RESOLVED",
            "key",
            "yellow",
            "Key estimators disagree; metadata equals one of them and sets the value (M4)",
        ),
        _r("LOW_MARGIN", "key", "yellow", "S-KEY top-2 margin under margin_min (0.5, interim) or unknown"),
        _r("VERY_LOW_MARGIN", "key", "red", "S-KEY top-2 margin under 0.03"),
        _r("LOW_VOTE", "key", "yellow", "Under 60 % of S-KEY windows vote for the top key"),
        _r("KEY_SINGLE_WINDOW", "key", "yellow", "Clip too short for more than one S-KEY window: no vote"),
        _r(
            "META_RELATIVE",
            "key",
            "yellow",
            "Samplette key is the relative of the analysis key: Samplette value used",
        ),
        _r("KEY_FAILED", "key", "red", "No key from either estimator"),
        # downbeat
        _r(
            "DOWNBEAT_UNRELIABLE",
            "downbeat",
            "yellow",
            "Downbeats too few or irregular: beat 0 = first beat, name gets ?",
        ),
        # system
        _r(
            "ANALYSIS_FAILED",
            "system",
            "red",
            "Analysis failed 3 times; inserted unwarped as ?? BPM · ?? key !",
        ),
        _r(
            "ANALYZER_UNAVAILABLE",
            "system",
            "red",
            "The analysis models could not load (3 tries), or analysis of an existing Live clip failed "
            "(clip only gets a ? prefix). Fix the models, then re-analyse (follow-up command)",
        ),
        _r("REGION_SPANS_TRACKS", "system", "red", "The marked region crosses a track change"),
        _r("SILENT_INPUT", "system", "red", "Under 1 s of non-silent audio in the segment"),
        _r(
            "SILENT_CAPTURE",
            "system",
            "red",
            "The capture is digital silence (muted tab or peak 0); never analysed",
        ),
        _r(
            "CAPTURE_NO_INPUT",
            "system",
            "red",
            "Silent region and a dead capture input (no audio from the tab): not the music",
        ),
        _r("UNSAVED_CLIP", "system", "red", "The Live clip has no file path (not saved)"),
        _r("INSERT_FAILED", "system", "red", "The device could not insert the clip"),
        _r("WARP_FAILED", "system", "red", "The device could not write the warp markers"),
        _r("CAPTURE_DROPOUTS", "system", "yellow", "The capture dropped audio quanta"),
        _r("TIMELINE_MISSING", "system", "yellow", "No track timeline: segmentation used silence only"),
        _r("WARP_FALLBACK", "system", "yellow", "Clip was trimmed to the anchor (clip_mode=aligned)"),
        # segment context, set by F7 (wave 2 rulings A2-A8); caps the clip, never raises it
        _r(
            "META_INCOMPLETE",
            "system",
            "yellow",
            "Capture metadata incomplete: no buffer_start_frame (0 assumed), "
            "a Samplette title that no timeline entry confirms (not used), "
            "or no reliable track name at all (A15)",
        ),
        _r("TRACK_BOUNDARY_NEAR", "system", "yellow", "The region is within 250 ms of a track change"),
        _r(
            "REGION_HAS_GAP",
            "system",
            "yellow",
            "Silence gap inside the region, silence over 1.0 s at a region edge, "
            "or under 50% of the region active",
        ),
        _r("REGION_CLAMPED", "system", "yellow", "The region start was clamped to the oldest buffered audio"),
        _r(
            "CLIP_TOO_SHORT",
            "system",
            "red",
            "Marked region under 1.0 s, or under 1.0 s of active audio in it; never analysed",
        ),
        _r(
            "UNSUPPORTED_AUDIO",
            "system",
            "red",
            "The file is not WAV, AIFF or FLAC, or cannot be decoded: nothing was analyzed (/analyze 415)",
        ),
        _r("BUFFER_UNREADABLE", "system", "red", "Captured audio unreadable: nothing was analyzed"),
        _r("INVALID_SIGNALS", "system", "red", "The signals contained NaN or infinity: nothing was scored"),
        _r("ALERT_FAILED", "system", "info", "The macOS notification could not be shown (level unchanged)"),
        _r(
            "AUDIT_WRONG_GREEN",
            "system",
            "red",
            "A human review (audit, Needs review, /label) found a green wrong: alert, result unchanged",
        ),
        _r("SYNC_FAILED", "system", "info", "A copy to the sync folder failed; retried later"),
        _r("SYNC_DIR_INVALID", "system", "info", "Sync folder missing or unusable; nothing copied"),
        _r("SYNC_SOURCE_MISSING", "system", "info", "A capture file left the library before sync"),
    ]
)

CALLER_SYSTEM_REASONS = frozenset(
    c
    for c, r in REASONS.items()
    if r.dimensions == ("system",) and c not in ("SILENT_INPUT", "INVALID_SIGNALS")
)
"""System codes a caller may pass in ``ScoreContext.system_reasons``."""


@dataclass(frozen=True)
class DimensionResult:
    level: Level
    reasons: tuple[str, ...]

    def as_dict(self) -> dict:
        return {"level": self.level, "reasons": list(self.reasons)}


def _dedupe(codes: list[str]) -> tuple[str, ...]:
    out: list[str] = []
    for c in codes:
        if c not in out:
            out.append(c)
    return tuple(out)


def _finish(red: list[str], yellow: list[str]) -> DimensionResult:
    if red:
        return DimensionResult("red", _dedupe(red + yellow))
    if yellow:
        return DimensionResult("yellow", _dedupe(yellow))
    return DimensionResult("green", ())


def worst(*levels: str) -> Level:
    return max(levels, key=lambda lv: _RANK[lv])  # type: ignore[return-value]


def rate_off(playback_rate: float | None, tol: float) -> bool:
    """``playback_rate`` known and not 1.0 (within ``tol``)."""
    return playback_rate is not None and abs(playback_rate - 1.0) > tol


def bpm_level(
    f: BpmFusion,
    *,
    active_s: float,
    n_beats: int,
    c_es: float | None,
    drift: float | None,
    phase_jumps: int,
    playback_rate: float | None,
    th: Thresholds,
    warp_none: bool = False,
) -> DimensionResult:
    b = th.bpm
    red: list[str] = []
    yellow: list[str] = []
    both = f.t_bt is not None and f.t_es is not None
    rel_est = bpm_rel(f.t_bt, f.t_es, b.rel_tol) if both else None
    split = rel_est in ("third", "different")  # a non-octave estimator disagreement
    meta_with_bt = meta_agrees(f.t_bt, f.t_meta, b.meta_rel_tol, b.meta_abs_bpm)
    # Leader ruling 2026-12-21: a non-octave split is red unless metadata agrees with Beat This (A)
    conflict = f.conflict or (split and not meta_with_bt)

    # red rules
    if active_s < b.active_red_s:
        red.append("TOO_SHORT")
    if f.a is None:
        red.append("NO_BEATS")
    if conflict:
        red.append("ESTIMATOR_CONFLICT")
    if drift is not None and drift > b.drift_red:
        red.append("DRIFT_SEVERE")
    if rate_off(playback_rate, b.playback_rate_tol):
        red.append("PLAYBACK_RATE")
    if warp_none:
        red.append("WARP_UNAVAILABLE")

    # green conditions (B-G1..B-G7); B-G8 is the PLAYBACK_RATE red rule
    if active_s < b.active_green_s:
        yellow.append("AUDIO_SHORT")
    if n_beats < b.n_beats_green:
        yellow.append("FEW_BEATS")
    if (f.t_bt is None) != (f.t_es is None):
        yellow.append("MODEL_FALLBACK")
    elif rel_est == "octave":
        yellow.append("EST_OCTAVE")
    elif split and not conflict:
        yellow.append("EST_DISAGREE")
    if f.octave_ambiguous:
        yellow.append("OCTAVE_AMBIGUOUS")  # user rule 2026-12-21: even when BT, ES and metadata agree
    if c_es is None or c_es < b.c_es_min:
        yellow.append("LOW_BEAT_CONF")
    if drift is None or drift > b.drift_max:
        yellow.append("TEMPO_DRIFT")
    if phase_jumps > b.phase_jumps_max:
        yellow.append("PHASE_JUMPS")
    if f.t_meta is not None and f.a is not None:
        rel_meta = bpm_rel(f.a, f.t_meta, b.rel_tol)
        if f.meta_resolved and not f.conflict:
            yellow.append("META_RESOLVED")
        elif rel_meta == "octave":
            yellow.append("META_OCTAVE")
        elif rel_meta != "same":
            yellow.append("META_DISAGREE")
    return _finish(red, yellow)


def key_level(
    f: KeyFusion,
    *,
    active_s: float,
    sk_margin: float | None,
    sk_vote: float | None,
    single_window: bool,
    playback_rate: float | None,
    th: Thresholds,
) -> DimensionResult:
    k, b = th.key, th.bpm
    red: list[str] = []
    yellow: list[str] = []
    both = f.sk1 is not None and f.es is not None
    rel_est = key_rel(f.sk1, f.es) if both else None
    meta_equals_one = f.meta is not None and (f.meta == f.sk1 or f.meta == f.es)

    # red rules
    if active_s < b.active_red_s:
        red.append("TOO_SHORT")
    if f.a is None:
        red.append("KEY_FAILED")
    if rel_est == "other" and not meta_equals_one:
        red.append("EST_DISAGREE")
    if f.sk1 is not None and sk_margin is not None and sk_margin < k.margin_red:
        red.append("VERY_LOW_MARGIN")
    if rate_off(playback_rate, b.playback_rate_tol):
        red.append("PLAYBACK_RATE")

    # green conditions (K-G1..K-G5); K-G6 is the PLAYBACK_RATE red rule
    if active_s < b.active_green_s:
        yellow.append("AUDIO_SHORT")
    if (f.sk1 is None) != (f.es is None):
        yellow.append("MODEL_FALLBACK")
    elif rel_est == "relative":
        yellow.append("EST_RELATIVE")
    elif rel_est == "parallel":
        yellow.append("EST_PARALLEL")
    elif rel_est == "fifth":
        yellow.append("EST_FIFTH")
    elif rel_est == "other" and meta_equals_one:
        yellow.append("KEY_META_RESOLVED")
    if f.sk1 is not None:
        if sk_margin is None or sk_margin < k.margin_min:
            yellow.append("LOW_MARGIN")
        if single_window or sk_vote is None:
            yellow.append("KEY_SINGLE_WINDOW")
        elif sk_vote < k.vote_min:
            yellow.append("LOW_VOTE")
    if f.meta is not None and f.a is not None:
        rel_meta = key_rel(f.a, f.meta)
        if rel_meta != "same":
            if f.meta_resolved:
                yellow.append("KEY_META_RESOLVED")
            elif rel_meta == "relative":
                yellow.append("META_RELATIVE")
            else:
                yellow.append("META_DISAGREE")
    return _finish(red, yellow)


def downbeat_level(
    n: int, spacing_mode: int | None, spacing_share: float | None, th: Thresholds
) -> DimensionResult:
    d = th.downbeat
    ok = (
        n >= d.n_min
        and spacing_mode in d.spacing_modes
        and spacing_share is not None
        and spacing_share >= d.spacing_share_min
    )
    return DimensionResult("green", ()) if ok else DimensionResult("yellow", ("DOWNBEAT_UNRELIABLE",))


def system_level(codes: list[str] | tuple[str, ...]) -> DimensionResult:
    """Level from system codes: any red code -> red; any yellow -> yellow; info codes never change it."""
    for c in codes:
        if c not in REASONS or "system" not in REASONS[c].dimensions:
            raise ValueError(f"unknown system reason {c!r}")
    codes = _dedupe(list(codes))
    sev = {REASONS[c].severity("system") for c in codes}
    red = [c for c in codes if REASONS[c].severity("system") == "red"]
    yellow = [c for c in codes if REASONS[c].severity("system") == "yellow"]
    info = [c for c in codes if REASONS[c].severity("system") == "info"]
    level: Level = "red" if "red" in sev else "yellow" if "yellow" in sev else "green"
    return DimensionResult(level, tuple(red + yellow + info))
