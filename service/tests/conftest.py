"""Suite-wide fixtures.

F13: every test gets a fresh alert notifier that behaves like CI (platform ``linux``: ``notify`` returns
False for yellow/red, as on ubuntu) and a runner that records instead of calling ``osascript``. So no real
notification is ever shown by pytest, on the Mac included. Alert tests build their own ``Notifier``.
"""

from __future__ import annotations

import pytest

from crate_capture import alerts


class _NoOsascript:
    def __init__(self):
        self.calls: list[list[str]] = []

    def __call__(self, argv: list[str], timeout: float) -> tuple[int, str]:
        self.calls.append(argv)
        return 0, ""


@pytest.fixture(autouse=True)
def _alerts_sandbox(monkeypatch):
    monkeypatch.setattr(alerts, "IMPLEMENTED", False)
    n = alerts.reset(runner=_NoOsascript(), platform="linux", which=lambda _name: None)
    yield n
    alerts.reset(runner=_NoOsascript(), platform="linux", which=lambda _name: None)


def pytest_collection_modifyitems(config, items):
    """S4: the real-osascript test shows a banner, so it is opt-in: deselected unless ``-m`` names ``mac``."""
    if "mac" in (config.option.markexpr or "").replace("not mac", ""):
        return
    keep, drop = [], []
    for item in items:
        (drop if "alerts" in item.nodeid and item.get_closest_marker("mac") else keep).append(item)
    if drop:
        config.hook.pytest_deselected(items=drop)
        items[:] = keep
