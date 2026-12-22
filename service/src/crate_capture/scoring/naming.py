"""Clip and track names (spec §4.5, T12, T17, m5). Pure string functions."""

from __future__ import annotations

import re

from .agree import shown_bpm
from .fuse import BpmFusion, KeyFusion, first_not_same

SEP = " · "  # U+00B7 middle dot with spaces
DASH = " – "  # U+2013 en dash with spaces
NO_BPM = "?? BPM"
NO_KEY = "?? key"
FAILED_NEW_CLIP = f"{NO_BPM}{SEP}{NO_KEY} !"  # T17: a new capture whose analysis failed
FAILED_NEW_CLIP_BPM_ONLY = f"{NO_BPM} !"  # M1 (features.key = false)


def failed_new_clip_name(*, key_enabled: bool = True) -> str:
    return FAILED_NEW_CLIP if key_enabled else FAILED_NEW_CLIP_BPM_ONLY


_WS = re.compile(r"\s+")


def fmt_bpm(x: float, round_tol: float = 0.05) -> str:
    """An integer if within ``round_tol`` of one (inclusive), else one decimal: 85.04 -> 85, 85.06 -> 85.1."""
    v = shown_bpm(x, round_tol)
    return str(int(v)) if v.is_integer() else f"{v:.1f}"


def bpm_part(f: BpmFusion, *, bpm_green: bool, downbeat_green: bool, rel_tol: float, round_tol: float) -> str:
    """``85 BPM`` / ``85 BPM? (170)`` / ``85 BPM?`` / ``?? BPM``. The number is always ``warp_bpm`` (C2)."""
    if f.warp_bpm is None:
        return NO_BPM
    shown = fmt_bpm(f.warp_bpm, round_tol)
    part = f"{shown} BPM"
    if not bpm_green:
        part += "?"
        # runner-up relative to what the name shows (= the spec's "not same as value" unless M4 conflicts)
        ru = first_not_same(f.candidates, f.warp_bpm, rel_tol)
        if f.shown_in_band:
            # OCTAVE_AMBIGUOUS on the shown tempo: the double of the shown number, e.g. "85.7 BPM? (171.4)",
            # "70 BPM? (140)". Otherwise (e.g. 120/80/80, value 80 in band) the normal runner-up is shown.
            ru = 2 * shown_bpm(f.warp_bpm, round_tol)
        if ru is not None and fmt_bpm(ru, round_tol) != shown:
            part += f" ({fmt_bpm(ru, round_tol)})"
    elif not downbeat_green:
        part += "?"
    return part


def octave_bpm_part(low: float, high: float, *, downbeat_green: bool, round_tol: float) -> str:
    """M1 octave-only doubt: ``90 BPM (or 180)``; ``90 BPM? (or 180)`` if the downbeat is unsure too."""
    q = "" if downbeat_green else "?"
    return f"{fmt_bpm(low, round_tol)} BPM{q} (or {fmt_bpm(high, round_tol)})"


OCTAVE_FLAG = re.compile(r"\(or \d+(\.\d)?\)")
"""``(or 180)`` marks a non-green name as surely as ``?`` (M1 leader ruling)."""


def is_flagged(name: str) -> bool:
    return "?" in name or "!" in name or bool(OCTAVE_FLAG.search(name))


def key_part(f: KeyFusion, *, key_green: bool) -> str:
    """``D min`` / ``D min / F maj?`` / ``D min?`` / ``?? key``."""
    if f.value is None:
        return NO_KEY
    if key_green:
        return f.value.short
    if f.runner_up is not None:
        return f"{f.value.short} / {f.runner_up.short}?"
    return f"{f.value.short}?"


def clip_name(bpm: str, key: str | None, *, clip_green: bool, system_red: bool) -> str:
    """Join the parts (``key=None``: BPM only, M1); a non-green clip always shows ``?``; a system red appends
    `` !``."""
    name = bpm if key is None else f"{bpm}{SEP}{key}"
    if not clip_green and "?" not in name and not OCTAVE_FLAG.search(name):
        name += " ?"
    if system_red:
        name += " !"
    return name


def failed_existing_clip_name(original: str) -> str:
    """m5: analysis of an existing Live clip failed -> only a ``? `` prefix on its current name."""
    original = _clean(original)
    if original.startswith("? "):
        return original
    return f"? {original}" if original else "?"


def _clean(s: str | None) -> str:
    if not isinstance(s, str):
        return ""
    return _WS.sub(" ", s).strip()


def _cap(s: str, max_len: int) -> str:
    return s if len(s) <= max_len else s[: max_len - 1].rstrip() + "…"


def track_name(
    *,
    artist: str | None = None,
    title: str | None = None,
    youtube_id: str | None = None,
    hhmm: str | None = None,
    max_len: int = 100,
) -> str:
    """``Artist – Title``; one of them alone; else ``YouTube <id>``; else ``Capture HH:MM``.

    ``hhmm`` is the capture's local wall-clock time, formatted by the caller (this module never reads a
    clock). Whitespace (including newlines) collapses to one space; names are capped at ``max_len``.
    """
    a, t, y = _clean(artist), _clean(title), _clean(youtube_id)
    if a and t:
        name = f"{a}{DASH}{t}"
    elif a or t:
        name = a or t
    elif y:
        name = f"YouTube {y}"
    else:
        h = _clean(hhmm)
        name = f"Capture {h}" if h else "Capture"
    return _cap(name, max_len)
