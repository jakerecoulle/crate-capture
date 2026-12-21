"""Key names, S-KEY windowing and window vote (spec §4.2 "S-KEY"). Pure; no model.

Canonical names: ``<tonic> <major|minor>`` with tonics ``C Db D Eb E F F# G Ab A Bb B``
(``common.v1.json#/$defs/key_name``). Raw spellings (S-KEY ``D# Major``, Essentia ``C#``) never
leave this module.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass

import numpy as np

TONICS = ("C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")
_PC = {
    "C": 0, "B#": 0, "C#": 1, "Db": 1, "D": 2, "D#": 3, "Eb": 3, "E": 4, "Fb": 4, "E#": 5, "F": 5,
    "F#": 6, "Gb": 6, "G": 7, "G#": 8, "Ab": 8, "A": 9, "A#": 10, "Bb": 10, "B": 11, "Cb": 11,
}  # fmt: skip
_KEY_RE = re.compile(r"^\s*([A-Ga-g])([#b♯♭]?)\s*[:\s]?\s*(major|minor|maj|min|M|m)?\s*$", re.IGNORECASE)

WINDOW_S = 20.0
HOP_S = 10.0


class KeyNameError(ValueError):
    pass


def key_name(tonic: str, mode: str) -> str:
    """Normalise a (tonic, mode) pair from any model to the canonical name."""
    t = tonic.strip().replace("♯", "#").replace("♭", "b")
    t = t[:1].upper() + t[1:]
    if t not in _PC:
        raise KeyNameError(f"unknown tonic {tonic!r}")
    m = mode.strip().lower()
    if m in ("major", "maj"):
        m = "major"
    elif m in ("minor", "min"):
        m = "minor"
    else:
        raise KeyNameError(f"unknown mode {mode!r}")
    return f"{TONICS[_PC[t]]} {m}"


def parse_key(text: str) -> str:
    """``"D# Major"``, ``"Bb minor"``, ``"F#m"`` -> canonical. Case of ``M``/``m`` alone is respected."""
    mt = _KEY_RE.match(text)
    if not mt:
        raise KeyNameError(f"unparseable key {text!r}")
    letter, acc, mode = mt.groups()
    if mode is None or mode == "M":
        mode_n = "major"
    elif mode == "m":
        mode_n = "minor"
    else:
        mode_n = mode
    return key_name(letter.upper() + acc, mode_n)


def window_starts(duration_s: float, window_s: float = WINDOW_S, hop_s: float = HOP_S) -> list[float]:
    """Window start times. Hop ``hop_s`` while the window fits, plus one window aligned to the end
    if it uncovers at least ``hop_s / 2`` of new audio (a near-duplicate tail would double-vote).
    Shorter than one window -> a single window at 0.

    90 s -> 8 (0..70), 25 s -> 2 (0, 5), 20.1 s -> 1, 31 s -> 2, 20 s -> 1, 5 s -> 1.
    """
    if duration_s <= window_s + 1e-9:
        return [0.0]
    n = int(math.floor((duration_s - window_s) / hop_s + 1e-9)) + 1
    starts = [k * hop_s for k in range(n)]
    if duration_s - (starts[-1] + window_s) >= hop_s / 2 - 1e-9:
        starts.append(duration_s - window_s)
    return starts


@dataclass(frozen=True)
class KeyVote:
    p: np.ndarray  # (24,) mean of window softmaxes, in the model's own class order
    top: list[tuple[str, float]]  # top 2 (canonical name, p)
    margin: float
    vote: float | None  # share of windows whose argmax == top-1; null with one window
    n_windows: int


def aggregate(window_probs: list[np.ndarray], class_names: list[str]) -> KeyVote | None:
    """Mean of per-window softmaxes -> top 2, margin and window vote.

    Windows with non-finite output are dropped; none left -> ``None``. A single window gives
    ``vote = None`` (``KEY_SINGLE_WINDOW``: a one-window vote is vacuous, wave 1 clarification).
    """
    rows = [np.asarray(w, dtype=np.float64) for w in window_probs]
    rows = [r for r in rows if r.shape == (len(class_names),) and np.all(np.isfinite(r))]
    if not rows:
        return None
    mat = np.vstack(rows)
    p = mat.mean(axis=0)
    order = np.argsort(-p, kind="stable")
    i1, i2 = int(order[0]), int(order[1])
    top = [(parse_key(class_names[i1]), float(p[i1])), (parse_key(class_names[i2]), float(p[i2]))]
    vote = float(np.mean(mat.argmax(axis=1) == i1)) if len(rows) > 1 else None
    return KeyVote(p=p, top=top, margin=float(p[i1] - p[i2]), vote=vote, n_windows=len(rows))
