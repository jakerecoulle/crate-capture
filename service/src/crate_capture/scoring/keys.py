"""Musical keys: tolerant parsing, canonical names (contract ``key_name``) and short display names."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

Mode = Literal["major", "minor"]

TONICS: tuple[str, ...] = ("C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")
"""Canonical spellings (contract ``common.v1.json#/$defs/key_name``): flats except F#."""

_LETTER = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
_KEY_RE = re.compile(r"^\s*([A-Ga-g])\s*([#♯b♭]?)\s*([A-Za-z]*)\s*$")
_MODES: dict[str, str] = {
    "major": "major",
    "maj": "major",
    "ionian": "major",
    "minor": "minor",
    "min": "minor",
    "aeolian": "minor",
}


@dataclass(frozen=True, order=True)
class Key:
    tonic: int  # 0..11, C = 0
    mode: Mode

    @property
    def name(self) -> str:
        """Canonical contract name, e.g. ``F# minor``."""
        return f"{TONICS[self.tonic]} {self.mode}"

    @property
    def short(self) -> str:
        """Clip-name form, e.g. ``F# min``."""
        return f"{TONICS[self.tonic]} {'maj' if self.mode == 'major' else 'min'}"

    def relative(self) -> Key:
        if self.mode == "major":
            return Key((self.tonic + 9) % 12, "minor")
        return Key((self.tonic + 3) % 12, "major")


def parse_key(text: str | None) -> Key | None:
    """Parse ``D minor``, ``D min``, ``Dm``, ``C#``, ``Bb major``, ``A# Major`` ... ; ``None`` if unparseable.

    A bare upper-case tonic (``D``) is major; ``Dm`` is minor. A bare lower-case tonic or any other text
    returns ``None`` (treated as absent: it can never produce a false ``same``).
    """
    if not isinstance(text, str):
        return None
    m = _KEY_RE.match(text)
    if not m:
        return None
    letter, acc, mode_s = m.groups()
    if letter.islower() and not mode_s:
        return None  # bare "d": ambiguous (some tools mean D minor), treat as absent
    tonic = _LETTER[letter.upper()]
    if acc in ("#", "♯"):
        tonic += 1
    elif acc in ("b", "♭"):
        tonic -= 1
    if mode_s == "":
        mode: Mode = "major"
    elif mode_s == "m":
        mode = "minor"
    elif mode_s == "M":
        mode = "major"
    elif mode_s.lower() in _MODES:
        mode = _MODES[mode_s.lower()]  # type: ignore[assignment]
    else:
        return None
    return Key(tonic % 12, mode)
