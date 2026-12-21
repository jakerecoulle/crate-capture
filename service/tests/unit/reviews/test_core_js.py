"""Runs the /label page's pure-logic tests (core_test.mjs) under node (T63, T64, T67, T68)."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_core_mjs():
    here = Path(__file__).parent
    r = subprocess.run(
        ["node", "--test", str(here / "core_test.mjs")], capture_output=True, text=True, timeout=120
    )
    assert r.returncode == 0, r.stdout[-4000:] + r.stderr[-2000:]
