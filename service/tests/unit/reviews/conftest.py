from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from ..api.helpers import make_client


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("CRATE_CAPTURE_HOME", raising=False)
    monkeypatch.delenv("CRATE_CAPTURE_LIBRARY", raising=False)
    monkeypatch.delenv("CRATE_FAULT", raising=False)
    return tmp_path


class _IdlePipeline:
    name = "idle"

    def start(self, ctx) -> None: ...
    def stop(self) -> None: ...
    def kick(self) -> None: ...
    def checks(self) -> dict:
        return {"models": (True, "idle"), "worker": (True, "idle")}


@pytest.fixture
def alerts_sent(monkeypatch):
    sent = []
    from crate_capture import alerts

    monkeypatch.setattr(alerts, "notify", lambda **kw: sent.append(kw) or True)
    return sent


@pytest.fixture
def client(home, alerts_sent):
    with make_client(home, pipeline=_IdlePipeline()) as c:
        yield c


@pytest.fixture
def app(client):
    return client.app


_REPO_SERVICE = Path(__file__).resolve().parents[3]
_GUARDED = [
    *sorted((_REPO_SERVICE / "golden").glob("*.*")),
    _REPO_SERVICE / "src" / "crate_capture" / "thresholds.toml",
]


def _digest() -> dict[str, str]:
    return {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in _GUARDED if p.is_file()}


@pytest.fixture(scope="session", autouse=True)
def repo_golden_untouched():
    """T09/T81 safety: the committed corpus and thresholds are byte-identical after the F17 suite."""
    before = _digest()
    yield
    assert _digest() == before, "the F17 tests changed the repo's golden corpus or thresholds"


@pytest.fixture
def clock_step():
    import time

    return lambda: time.sleep(0.005)
