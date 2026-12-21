"""F6 event-log integration tests. Reuses the F6 unit helpers (tests/unit/api/helpers.py)."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

TESTS = Path(__file__).resolve().parents[2]
if str(TESTS) not in sys.path:
    sys.path.insert(0, str(TESTS))

from unit.api.helpers import FakeClock  # noqa: E402


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    for v in ("CRATE_CAPTURE_HOME", "CRATE_CAPTURE_LIBRARY", "CRATE_FAULT", "CRATE_CAPTURE_PORT"):
        monkeypatch.delenv(v, raising=False)
    return tmp_path


@pytest.fixture
def clock():
    return FakeClock()
