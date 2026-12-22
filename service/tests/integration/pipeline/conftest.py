"""F12 fixtures; helpers live in ``f12_helpers.py``."""

from __future__ import annotations

import pytest


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    for v in (
        "CRATE_CAPTURE_HOME",
        "CRATE_CAPTURE_LIBRARY",
        "CRATE_FAULT",
        "CRATE_CAPTURE_PORT",
        "CRATE_CHILD_FAULT",
        "CRATE_ANALYZER_MODELS",
        "CRATE_ANALYZER_ARGS",
    ):
        monkeypatch.delenv(v, raising=False)
    return tmp_path


@pytest.fixture(scope="module")
def shared_home(tmp_path_factory):
    return tmp_path_factory.mktemp("f12shared")
