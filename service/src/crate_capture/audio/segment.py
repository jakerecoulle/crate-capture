"""Segmentation (spec §4.1, F7; rulings in ``.team/design/wave2-rulings.md`` F7 A1-A9).

Picks the audio the analyser sees (the *segment*) from the uploaded ring buffer, and raises the
system reason codes that come from the capture's shape. Everything is in integer **buffer** frames
(the coordinates of ``capture-meta.region``); seconds are ``frames / sr``. ``clip.wav`` is the exact
region (``clip_mode=region``); F4 gets ``clip_offset_s`` so its times are relative to ``clip.wav``.

R1: a cut must never silently misalign. Every doubt about the timeline, the region or the audio
becomes a reason code; nothing is clamped or defaulted silently.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass, field
from os import PathLike
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from crate_capture.audio import io
from crate_capture.audio.cut import ClipInfo, cut_clip

log = logging.getLogger(__name__)

SEGMENTER_VERSION = 1
"""``analyzer_version.segmenter`` (golden gate G1). Bump on any change to the rules below."""


class SegmentError(ValueError):
    """The meta does not describe this audio (frames, rate) or the region is invalid. Never clamped."""


@dataclass(frozen=True)
class SegmentParams:
    """Spec §4.1 constants and ruling A3. ``thresholds.toml`` has no ``[segment]`` table (F5's strict loader
    rejects unknown keys), so the defaults live here."""

    max_s: float = 120.0
    silence_dbfs: float = io.SILENCE_DBFS
    """A 50 ms frame is silent iff its RMS is strictly below this."""
    silence_min_s: float = 1.5
    """A silence run is a boundary iff it lasts at least this long (whole 50 ms frames)."""
    boundary_guard_s: float = 0.25
    """Audio this near a track change is not in any run; a region edge this near: TRACK_BOUNDARY_NEAR."""
    silent_active_s: float = 1.0
    clip_min_s: float = 1.0
    """Clip shorter than this, or with less active audio than this: CLIP_TOO_SHORT (red)."""
    gap_edge_s: float = 1.0
    """Leading or trailing silence in the region longer than this: REGION_HAS_GAP."""
    region_active_min: float = 0.5
    """Active share of the region below this: REGION_HAS_GAP."""
    peak_mismatch_db: float = 20.0 * math.log10(2.0)
    """Meta peak vs sample peak further apart than this (a factor of 2): note PEAK_MISMATCH."""
    frame_s: float = io.FRAME_S

    def __post_init__(self) -> None:
        for k in ("max_s", "silence_min_s", "frame_s", "clip_min_s"):
            v = getattr(self, k)
            if not (isinstance(v, int | float) and math.isfinite(v) and v > 0):
                raise ValueError(f"SegmentParams.{k} must be a finite number > 0, got {v!r}")
        for k in (
            "boundary_guard_s",
            "silent_active_s",
            "gap_edge_s",
            "region_active_min",
            "peak_mismatch_db",
        ):
            v = getattr(self, k)
            if not (isinstance(v, int | float) and math.isfinite(v) and v >= 0):
                raise ValueError(f"SegmentParams.{k} must be a finite number >= 0, got {v!r}")


# System codes F7 raises (rulings A2-A8 add the last five; F5's table rows are a follow-up).
RED = frozenset({"REGION_SPANS_TRACKS", "SILENT_CAPTURE", "SILENT_INPUT", "CLIP_TOO_SHORT"})
YELLOW = frozenset(
    {"TIMELINE_MISSING", "META_INCOMPLETE", "TRACK_BOUNDARY_NEAR", "REGION_HAS_GAP", "REGION_CLAMPED"}
)
CODES = RED | YELLOW
F5_DERIVED = frozenset({"SILENT_INPUT", "TIMELINE_MISSING", "REGION_SPANS_TRACKS"})
"""F5 derives these from ``signals.active_s`` and ``signals.health``; not passed as caller reasons."""
SKIP = frozenset({"SILENT_CAPTURE", "SILENT_INPUT", "CLIP_TOO_SHORT"})
"""Any of these: the models are not run (the result is red regardless)."""


@dataclass(frozen=True)
class Zone:
    start: int
    end: int
    kind: str  # "track" | "silence"


@dataclass(frozen=True)
class SegmentPlan:
    sr: int
    buffer_frames: int
    region: tuple[int, int]
    run: tuple[int, int]
    segment: tuple[int, int]
    bounded_by: tuple[str, str]
    active_s: float
    timeline_present: bool
    region_spans_tracks: bool
    reasons: tuple[str, ...]
    region_active_s: float = 0.0
    """Active seconds of the region itself (``clip.wav``), on the region's own 50 ms grid."""
    track: dict[str, Any] | None = None
    boundaries: tuple[int, ...] = ()
    """Rebased track-change frames inside the buffer (for tests and the bench)."""
    notes: tuple[str, ...] = field(default=())

    @property
    def clip_len_s(self) -> float:
        return (self.region[1] - self.region[0]) / self.sr

    @property
    def clip_offset_s(self) -> float:
        """Clip start minus segment start, seconds: ``extract_signals(clip_offset_s=...)``."""
        return (self.region[0] - self.segment[0]) / self.sr

    @property
    def skip_analysis(self) -> bool:
        return any(r in SKIP for r in self.reasons)

    @property
    def level(self) -> str:
        """The system level F7's reasons imply on their own (F5 decides the clip level)."""
        if any(r in RED for r in self.reasons):
            return "red"
        return "yellow" if self.reasons else "green"

    def caller_reasons(self) -> tuple[str, ...]:
        """For ``ScoreContext.system_reasons``: everything F5 does not derive itself."""
        return tuple(r for r in self.reasons if r not in F5_DERIVED)

    def health(self, meta: dict) -> dict[str, Any]:
        """The ``signals/1`` health block (dropped quanta and playback rate forwarded unchanged)."""
        h = meta.get("capture_health") or {}
        return {
            "dropped_quanta": int(h.get("dropped_quanta", 0)),
            "playback_rate": h.get("playback_rate"),
            "timeline_present": self.timeline_present,
            "region_spans_tracks": self.region_spans_tracks,
        }

    def result_segment(self) -> dict[str, Any]:
        """``result/1`` ``segment``: buffer seconds."""
        return {
            "start_s": self.segment[0] / self.sr,
            "end_s": self.segment[1] / self.sr,
            "active_s": self.active_s,
            "bounded_by": list(self.bounded_by),
        }


# ---------------------------------------------------------------- timeline


def _identity(e: dict) -> str | None:
    yt, title = e.get("youtube_id"), e.get("title")
    if yt:
        return f"yt:{yt}"
    if title:
        return f"title:{title}"
    return None


@dataclass(frozen=True)
class _Timeline:
    present: bool
    boundaries: tuple[int, ...]
    entries: tuple[tuple[int, dict], ...]  # (rebased frame clamped to >= 0, entry), sorted
    reasons: tuple[str, ...]
    notes: tuple[str, ...]


def _timeline(meta: dict, n: int) -> _Timeline:
    reasons: list[str] = []
    notes: list[str] = []
    raw = meta.get("timeline") or []
    health = meta.get("capture_health") or {}
    bsf = health.get("buffer_start_frame")
    if bsf is None:
        bsf = 0
        reasons.append("META_INCOMPLETE")
        notes.append("BUFFER_START_FRAME_MISSING")
        log.warning("capture-meta has no buffer_start_frame; timeline assumed buffer-relative")
    elif isinstance(bsf, bool) or not isinstance(bsf, int) or bsf < 0:
        raise SegmentError(f"buffer_start_frame must be an integer >= 0, got {bsf!r}")
    tracks = []
    for e in raw:
        if e.get("kind") != "track":
            continue
        f = e.get("frame")
        if isinstance(f, bool) or not isinstance(f, int):
            raise SegmentError(f"timeline frame must be an integer, got {f!r}")
        tracks.append((f - bsf, e))
    ignored = len(raw) - len(tracks)
    if ignored:
        notes.append("TIMELINE_KINDS_IGNORED")  # seek/pause/play/rate are F21's
    if any(f >= n for f, _ in tracks):
        # F3 drops events at or past the buffer end, so this means the frame spaces disagree
        # (e.g. absolute frames with buffer_start_frame missing after a ring wrap). Trust nothing.
        log.warning("timeline does not fit the buffer; ignored", extra={"frames": n, "bsf": bsf})
        return _Timeline(
            False,
            (),
            (),
            tuple(dict.fromkeys([*reasons, "META_INCOMPLETE"])),
            (*notes, "TIMELINE_OUT_OF_BUFFER"),
        )
    tracks.sort(key=lambda t: t[0])  # stable: equal frames keep upload order
    entries: list[tuple[int, dict]] = []
    boundaries: list[int] = []
    prev: str | None = None
    have_prev = False
    for f, e in tracks:
        ident = _identity(e)
        if f <= 0:  # describes what was playing at buffer frame 0
            entries = [(0, e)]
            prev, have_prev = ident, True
            continue
        if have_prev and ident is not None and ident == prev:
            continue  # same track re-emitted: not a change
        boundaries.append(f)
        entries.append((f, e))
        prev, have_prev = ident, True
    present = any(_identity(e) is not None for _, e in tracks)
    return _Timeline(present, tuple(dict.fromkeys(boundaries)), tuple(entries), tuple(reasons), tuple(notes))


# ---------------------------------------------------------------- silence


def silence_runs(mono: np.ndarray, sr: int, p: SegmentParams = SegmentParams()) -> list[tuple[int, int]]:
    """Silence runs ``[start, end)`` in samples: >= ``silence_min_s`` of consecutive 50 ms frames with RMS
    strictly below ``silence_dbfs`` (the io.frame_dbfs grid, starting at buffer frame 0). A silent partial
    tail frame extends a run to the end of the buffer."""
    hop = int(round(p.frame_s * sr))
    if hop <= 0:
        return []
    db = io.frame_dbfs(mono, sr, p.frame_s)
    silent = list(db < p.silence_dbfs)
    k = len(silent)
    tail = len(mono) - k * hop
    if tail > 0:
        t = mono[k * hop :].astype(np.float64)
        rms = math.sqrt(float(np.mean(t * t)))
        silent.append(20 * math.log10(max(rms, 1e-12)) < p.silence_dbfs)
    min_frames = math.ceil(p.silence_min_s / p.frame_s - 1e-9)
    out: list[tuple[int, int]] = []
    i = 0
    while i < len(silent):
        if not silent[i]:
            i += 1
            continue
        j = i
        while j < len(silent) and silent[j]:
            j += 1
        if j - i >= min_frames:
            out.append((i * hop, min(j * hop, len(mono))))
        i = j
    return out


# ---------------------------------------------------------------- plan


def _pieces(n: int, zones: list[Zone]) -> list[tuple[int, int]]:
    out, cur = [], 0
    for z in sorted(zones, key=lambda z: (z.start, z.end)):
        if z.start > cur:
            out.append((cur, z.start))
        cur = max(cur, z.end)
    if cur < n:
        out.append((cur, n))
    return out


def _edge_label(frame: int, side: str, n: int, zones: list[Zone]) -> str:
    if side == "start" and frame == 0:
        return "start"
    if side == "end" and frame == n:
        return "end"
    touching = [z.kind for z in zones if z.start <= frame <= z.end]
    if "track" in touching:
        return "track"
    if touching:
        return "silence"
    return "max"


def _peaks_disagree(meta_pk: float, pk: float, db: float) -> bool:
    """Zero vs non-zero, or more than ``db`` apart (review M2: a free end-to-end alignment check)."""
    if (meta_pk == 0.0) != (pk == 0.0):
        return True
    if meta_pk == 0.0:
        return False
    return abs(20.0 * math.log10(pk / meta_pk)) > db


def plan_segment(
    mono: np.ndarray,
    sr: int,
    meta: dict,
    params: SegmentParams = SegmentParams(),
    *,
    region_peak: float | None = None,
) -> SegmentPlan:
    """Plan the analysed segment for one capture. ``mono`` is the whole buffer (``io.load_audio``).

    ``region_peak``: max |sample| of the region over every channel (``ClipInfo.peak``); when omitted it is
    recomputed from ``mono`` (a mono mix can cancel an anti-phase stereo signal, so pass it when you have it).
    """
    p = params
    n = len(mono)
    audio = meta.get("audio") or {}
    if audio.get("frames") not in (None, n):
        raise SegmentError(f"meta audio.frames {audio.get('frames')} != decoded {n}")
    if audio.get("sample_rate") not in (None, sr):
        raise SegmentError(f"meta audio.sample_rate {audio.get('sample_rate')} != decoded {sr}")
    region = meta.get("region") or {}
    a, b = region.get("in_frame"), region.get("out_frame")
    if any(isinstance(v, bool) or not isinstance(v, int) for v in (a, b)) or not (0 <= a < b <= n):
        raise SegmentError(f"region [{a}, {b}) invalid for a buffer of {n} frames")

    reasons: list[str] = []
    notes: list[str] = []
    tl = _timeline(meta, n)
    reasons += tl.reasons
    notes += tl.notes
    if not tl.present:
        reasons.append("TIMELINE_MISSING")

    guard = int(round(p.boundary_guard_s * sr))
    spans = any(a < f < b for f in tl.boundaries)
    if spans:
        reasons.append("REGION_SPANS_TRACKS")
    if any(abs(f - a) <= guard or abs(f - b) <= guard for f in tl.boundaries):
        reasons.append("TRACK_BOUNDARY_NEAR")

    silences = silence_runs(mono, sr, p)
    zones = [Zone(max(0, f - guard), min(n, f + guard), "track") for f in tl.boundaries]
    zones += [Zone(s, e, "silence") for s, e in silences]
    # A gap the user's region straddles (audio on both sides) with no track change inside the region.
    if not spans and any(a < s and e < b for s, e in silences):
        reasons.append("REGION_HAS_GAP")

    pieces = _pieces(n, zones)
    best, best_ov = None, 0
    for lo, hi in pieces:  # largest overlap with the region; ties -> the earlier piece
        ov = min(hi, b) - max(lo, a)
        if ov > best_ov:
            best, best_ov = (lo, hi), ov
    if best is None:
        run = (a, b)  # the region lies entirely in silence/guard zones: analyse only the region
        notes.append("REGION_OUTSIDE_RUNS")
        ca, cb = a, b
    else:
        run = best
        ca, cb = max(run[0], a), min(run[1], b)
    max_frames = int(round(p.max_s * sr))
    length = min(max_frames, run[1] - run[0])
    centre = (ca + cb) // 2
    s0 = min(max(centre - length // 2, run[0]), run[1] - length)
    seg = (s0, s0 + length)
    bounded = (_edge_label(seg[0], "start", n, zones), _edge_label(seg[1], "end", n, zones))
    active = io.active_seconds(mono[seg[0] : seg[1]], sr, p.silence_dbfs, p.frame_s)

    # The region itself (what Live gets): review M1. Leading/trailing silence > gap_edge_s or under half
    # active -> REGION_HAS_GAP; under clip_min_s of active audio (or of clip) -> CLIP_TOO_SHORT.
    rdb = io.frame_dbfs(mono[a:b], sr, p.frame_s)
    rsil = rdb < p.silence_dbfs
    region_active = float(np.count_nonzero(~rsil) * p.frame_s)
    lead = int(np.argmax(~rsil)) if (~rsil).any() else len(rsil)
    trail = int(np.argmax(~rsil[::-1])) if (~rsil).any() else len(rsil)
    if (b - a) / sr < p.clip_min_s or region_active < p.clip_min_s:
        reasons.append("CLIP_TOO_SHORT")
    elif (
        max(lead, trail) * p.frame_s > p.gap_edge_s + 1e-9
        or region_active < p.region_active_min * len(rsil) * p.frame_s
    ):
        reasons.append("REGION_HAS_GAP")
    h = meta.get("capture_health") or {}
    if h.get("clamped_start") is True:
        reasons.append("REGION_CLAMPED")
    pk = io.peak(mono[a:b]) if region_peak is None else float(region_peak)
    meta_pk = h.get("peak")
    if pk == 0.0:
        reasons.append("SILENT_CAPTURE")
    if meta_pk is not None and _peaks_disagree(float(meta_pk), pk, p.peak_mismatch_db):
        notes.append("PEAK_MISMATCH")
        log.error(
            "region peak from the samples disagrees with capture_health.peak",
            extra={"samples": pk, "meta": meta_pk},
        )
    if active < p.silent_active_s:
        reasons.append("SILENT_INPUT")

    track = None
    mid = (run[0] + run[1]) // 2
    for f, e in tl.entries:
        if f <= mid:
            track = {k: e.get(k) for k in ("youtube_id", "title", "artist")}

    return SegmentPlan(
        sr=sr,
        buffer_frames=n,
        region=(a, b),
        run=run,
        segment=seg,
        bounded_by=bounded,
        active_s=active,
        region_active_s=region_active,
        timeline_present=tl.present,
        region_spans_tracks=spans,
        reasons=tuple(sorted(dict.fromkeys(reasons))),
        track=track,
        boundaries=tl.boundaries,
        notes=tuple(dict.fromkeys(notes)),
    )


def metadata_for_run(meta: dict, plan: SegmentPlan) -> tuple[float | None, str | None, str | None]:
    """Samplette ``(t_meta, k_meta, note)``. Metadata is used only when it names the run's track
    (same youtube_id): values from another song must never set a fused value (M4)."""
    s = meta.get("samplette") or {}
    t, k = s.get("tempo"), s.get("key")
    if t is None and k is None:
        return None, None, None
    sid = s.get("youtube_id")
    rid = (plan.track or {}).get("youtube_id")
    if sid and rid and sid == rid:
        return t, k, None
    return None, None, "META_OTHER_TRACK" if (sid and rid) else "META_TRACK_UNKNOWN"


@dataclass(frozen=True)
class Prepared:
    clip: ClipInfo
    plan: SegmentPlan
    audio: io.Audio

    def segment_samples(self) -> np.ndarray:
        a, b = self.plan.segment
        return self.audio.samples[a:b]


def prepare(
    buffer_path: str | PathLike[str],
    meta: dict,
    clip_path: str | PathLike[str],
    params: SegmentParams = SegmentParams(),
) -> Prepared:
    """Cut ``clip.wav`` (exact region) and plan the segment. The one call F12 makes before F4/F5.

    Raises ``SegmentError`` / ``CutError`` / ``io.UnsupportedAudio``; never substitutes a default segment.
    """
    try:
        info = sf.info(str(buffer_path))
    except Exception as e:  # missing / unreadable: same error type as io.load_audio
        raise io.UnsupportedAudio(f"unreadable audio: {buffer_path}: {e}") from e
    audio = meta.get("audio") or {}
    for key, have in (("sample_rate", info.samplerate), ("frames", info.frames), ("channels", info.channels)):
        if audio.get(key) not in (None, have):
            raise SegmentError(
                f"meta audio.{key} {audio.get(key)} != file {have}"
            )  # before any clip is written
    region = meta.get("region") or {}
    clip = cut_clip(buffer_path, region.get("in_frame"), region.get("out_frame"), Path(clip_path))
    au = io.load_audio(buffer_path)
    ch = (meta.get("audio") or {}).get("channels")
    if ch is not None and ch != au.channels:
        raise SegmentError(f"meta audio.channels {ch} != file {au.channels}")
    plan = plan_segment(au.samples, au.sr, meta, params, region_peak=clip.peak)
    if clip.frames != plan.region[1] - plan.region[0]:  # pragma: no cover - cut_clip verifies this
        raise SegmentError("clip frames != region")
    return Prepared(clip=clip, plan=plan, audio=au)
