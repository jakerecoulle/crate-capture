"""F16 fixtures and helpers. Everything lives under pytest's tmp dir; HOME is pointed there too."""

from __future__ import annotations

import hashlib
import time
from dataclasses import replace
from pathlib import Path

import pytest

from crate_capture import sync

from ..api.helpers import FakeClock, config_for, make_client, post_ok, wait_state


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    for k in ("CRATE_CAPTURE_HOME", "CRATE_CAPTURE_LIBRARY", "CRATE_FAULT"):
        monkeypatch.delenv(k, raising=False)
    yield tmp_path
    sync.shutdown()


@pytest.fixture
def root(home) -> Path:
    """An existing sync folder (the user's cloud folder stand-in)."""
    r = home / "Cloud" / "crate"
    r.mkdir(parents=True)
    return r


@pytest.fixture
def off_client(home):
    """App with sync off: no worker races the test, which drives a :class:`sync.Syncer` by hand."""
    with make_client(home, cfg=config_for(home)) as c:
        yield c


class Mono:
    def __init__(self, t: float = 1000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


def syncer(client, sync_dir: Path | None, mono=None, **cfg_over) -> sync.Syncer:
    ctx = client.app.state.ctx
    cfg = replace(ctx.cfg, sync_dir=sync_dir, **cfg_over)
    return sync.Syncer(replace(ctx, cfg=cfg), monotonic=mono or Mono(), quiet_s=0)


def deliver(client, n: int = 1, **kw) -> list[str]:
    ids = []
    for i in range(n):
        cid, _, _ = post_ok(client, seed=i, **kw)
        ids.append(cid)
    for cid in ids:
        wait_state(client, cid, "delivering")
    return ids


def row(client, cid):
    with client.app.state.ctx.store.read() as conn:
        return conn.execute("SELECT * FROM captures WHERE capture_id=?", (cid,)).fetchone()


def lib_dir(client, cid) -> Path:
    return Path(row(client, cid)["dir"])


def dest(root: Path, client, cid) -> Path:
    return root.joinpath(*lib_dir(client, cid).parts[-3:])


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def synced_at(client, cid):
    return row(client, cid)["synced_at"]


def wait_synced(client, cid, timeout=5.0):
    deadline = time.monotonic() + timeout
    while synced_at(client, cid) is None:
        if time.monotonic() > deadline:
            raise AssertionError(f"{cid} not synced")
        time.sleep(0.01)


def errors(client, code):
    with client.app.state.ctx.store.read() as conn:
        return conn.execute("SELECT * FROM errors WHERE code=?", (code,)).fetchall()


__all__ = ["FakeClock", "Mono", "deliver", "dest", "errors", "lib_dir", "row", "sha", "synced_at", "syncer"]
