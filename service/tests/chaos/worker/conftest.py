"""F12 chaos: a real ``crate-capture serve`` with the real child (fake models), killed at named points."""

from __future__ import annotations

import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parents[2]
for p in (TESTS, TESTS / "integration" / "pipeline"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))
