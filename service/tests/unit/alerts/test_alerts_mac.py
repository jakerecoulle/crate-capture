"""F13 on the real Mac (``-m mac``; deselected on CI by marker): real ``osascript``, N32 canary, N36."""

from __future__ import annotations

import time

import pytest

from crate_capture.alerts import Notifier

pytestmark = pytest.mark.mac


def test_n32_n36_real_osascript_hostile_title_runs_no_code(tmp_path):
    canary = tmp_path / "pwned"
    hostile = f'Björk "x" \\ "; do shell script "touch {canary}" -- `touch {canary}` $(touch {canary})'
    n = Notifier(platform="darwin", which=lambda _n: None)
    t0 = time.monotonic()
    ok = n.notify(capture_id="mac-test", level="red", reasons=["ANALYSIS_FAILED", hostile], title=hostile)
    dt = time.monotonic() - t0
    assert ok is True, n.status()
    assert not canary.exists()
    assert dt < 5
