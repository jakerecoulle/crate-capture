"""Audit sampling (spec §4.5): about 1 in 5 greens is shown under "Audit" while calibrating."""

from __future__ import annotations

_HEX = frozenset("0123456789abcdefABCDEF")


def audit_bucket(capture_id: str | None, modulus: int) -> int | None:
    """``int(capture_id[-4:], 16) % modulus``; ``None`` if the id has no 4-hex tail (never audited).

    UUIDv7's last 12 hex digits are random (``rand_b``), so ids made in the same millisecond still spread.
    """
    if not isinstance(capture_id, str) or len(capture_id) < 4:
        return None
    tail = capture_id[-4:]
    if not set(tail) <= _HEX:
        return None
    return int(tail, 16) % modulus


def is_audit(level: str, calibrating: bool, capture_id: str | None, modulus: int) -> bool:
    """``audit = green ∧ calibrating ∧ bucket == 0``. Audit never changes the level or colour."""
    return level == "green" and calibrating and audit_bucket(capture_id, modulus) == 0
