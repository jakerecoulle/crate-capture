from __future__ import annotations

import pytest

from .helpers import FakeClock, make_client


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("CRATE_CAPTURE_HOME", raising=False)
    monkeypatch.delenv("CRATE_CAPTURE_LIBRARY", raising=False)
    monkeypatch.delenv("CRATE_FAULT", raising=False)
    return tmp_path


@pytest.fixture
def clock():
    return FakeClock()


@pytest.fixture
def client(home):
    with make_client(home) as c:
        yield c
