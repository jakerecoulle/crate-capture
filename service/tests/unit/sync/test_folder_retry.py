"""F16 folder absent/invalid (B), retry and restart (F), visibility (G), config and interface (I)."""

from __future__ import annotations

import inspect
import threading
import time
from dataclasses import replace
from pathlib import Path

import pytest

from crate_capture import sync
from crate_capture.config import ConfigError, load_config

from ..api.helpers import config_for, make_client, post_ok
from .helpers import Mono, deliver, dest, errors, lib_dir, sha, synced_at, syncer, wait_synced

# --- B: the root is never created -------------------------------------------------------------------------


def _all_paths(home: Path) -> set[Path]:
    return set(home.rglob("*"))


@pytest.mark.parametrize("kind", ["absent", "parent_absent", "file", "broken_symlink"])
def test_s10_s13_invalid_root_never_created(off_client, home, kind):
    (cid,) = deliver(off_client)
    if kind == "absent":
        root = home / "Cloud" / "crate"
    elif kind == "parent_absent":
        root = home / "Volumes" / "Backup" / "crate"
    elif kind == "file":
        root = home / "crate-file"
        root.write_bytes(b"not a folder")
    else:
        root = home / "link"
        root.symlink_to(home / "gone")
    before = _all_paths(home)
    s = syncer(off_client, root)
    assert s.sync_capture(cid) is sync.Outcome.DIR_INVALID
    after = {p for p in _all_paths(home) if "Logs" not in p.parts}
    assert after - before == set() or all("state.sqlite" in p.name for p in after - before)
    assert not (home / "Cloud").exists() and not (home / "Volumes").exists() and not (home / "gone").exists()
    if kind == "file":
        assert root.read_bytes() == b"not a folder"
    assert synced_at(off_client, cid) is None
    (e,) = errors(off_client, "SYNC_DIR_INVALID")
    assert str(root) in e["message"]


@pytest.mark.parametrize("where", ["same", "inside", "contains"])
def test_s16_overlapping_library_rejected(off_client, home, where):
    (cid,) = deliver(off_client)
    lib = off_client.app.state.ctx.library.root
    root = {"same": lib, "inside": lib / "2026", "contains": lib.parent}[where]
    root.mkdir(parents=True, exist_ok=True)
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.DIR_INVALID
    assert "overlaps the library" in errors(off_client, "SYNC_DIR_INVALID")[0]["message"]


def test_s18_icloud_sync_dir_allowed(off_client, home):
    (cid,) = deliver(off_client)
    root = home / "Library" / "Mobile Documents" / "com~apple~CloudDocs" / "crate"
    root.mkdir(parents=True)
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK


def test_root_vanishes_mid_pass_is_dir_invalid(off_client, root, monkeypatch):
    (cid,) = deliver(off_client)
    s = syncer(off_client, root)
    monkeypatch.setattr(s, "_check_root", lambda: root / "unmounted")  # passed the check, then gone
    assert s.sync_capture(cid) is sync.Outcome.DIR_INVALID
    assert not (root / "unmounted").exists()


# --- F: retry, restart -----------------------------------------------------------------------------------


def test_s50_outage_then_recovery_twenty_captures(off_client, home):
    ids = deliver(off_client, 20)
    root = home / "Cloud" / "crate"
    mono = Mono()
    s = syncer(off_client, root, mono)
    s.tick()
    assert all(synced_at(off_client, c) is None for c in ids)
    assert sum(s.attempts.values()) == 1  # DIR_INVALID stops the pass: no per-capture hammering
    root.mkdir(parents=True)  # the cloud folder appears
    mono.t += 300
    s.tick()
    assert all(synced_at(off_client, c) is not None for c in ids)
    for c in ids:
        src, dst = lib_dir(off_client, c), dest(root, off_client, c)
        assert {p.name: sha(p) for p in src.iterdir()} == {p.name: sha(p) for p in dst.iterdir()}
    with off_client.app.state.ctx.store.read() as conn:
        assert sync.backlog(conn, s.cfg) == 0


def test_s51_retry_once_per_interval(off_client, root, monkeypatch):
    (cid,) = deliver(off_client)
    mono = Mono()
    s = syncer(off_client, root, mono, sync_retry_s=300.0)

    def eio(a, b):
        raise OSError(5, "I/O error")

    monkeypatch.setattr(sync, "_replace", eio)
    assert s.tick() == pytest.approx(300)
    assert s.attempts[cid] == 1
    for _ in range(10):  # woken many times inside the interval: no retry
        mono.t += 29
        s.tick()
    assert s.attempts[cid] == 1
    mono.t += 10
    s.tick()
    assert s.attempts[cid] == 2
    monkeypatch.undo()
    mono.t += 300
    s.tick()
    assert synced_at(off_client, cid) is not None  # S54: failure then success
    assert errors(off_client, "SYNC_FAILED")[0]["count"] == 2


def test_retry_floor_is_one_second(off_client, root):
    s = syncer(off_client, root, sync_retry_s=0.0)
    assert s.tick() == pytest.approx(sync.MIN_RETRY_S)


def test_s24_fifo_single_worker(off_client, root, monkeypatch):
    ids = deliver(off_client, 8)
    order = []
    real = sync._replace

    def spy(a, b):
        if b.name == "meta.json":
            order.append(b.parent.name)
        real(a, b)

    monkeypatch.setattr(sync, "_replace", spy)
    s = syncer(off_client, root)
    for c in reversed(ids):  # enqueued in reverse: queue order wins
        s.enqueue(c)
    for c in ids:
        s.enqueue(c)  # duplicates are dropped
    with s._cond:
        assert list(s._queue) == list(reversed(ids))
    s._next_scan = float("inf")
    s.tick()
    assert order == list(reversed(ids))


def test_s19_changed_sync_dir_does_not_recopy(off_client, home, root):
    a, b = deliver(off_client, 2)
    assert syncer(off_client, root).sync_capture(a) is sync.Outcome.OK
    root2 = home / "Cloud2"
    root2.mkdir()
    s2 = syncer(off_client, root2)
    s2.tick()
    assert not dest(root2, off_client, a).exists()
    assert dest(root2, off_client, b).is_dir()


def test_s58_not_delivered_not_synced(home, root):
    from ..api.helpers import IdlePipeline

    cfg = replace(config_for(home), sync_dir=root)
    with make_client(home, cfg=cfg, pipeline=IdlePipeline()) as c:
        cid, _, _ = post_ok(c)
        s = syncer(c, root)
        assert s.sync_capture(cid) is sync.Outcome.SKIPPED
        s.tick()
        assert list(root.iterdir()) == []
        assert c.get("/v1/status").json()["sync_backlog"] == 1  # honest: not in the cloud yet


# --- the real worker in the app ---------------------------------------------------------------------------


def _worker(c, timeout=5.0) -> sync.Syncer:
    """``after_delivery`` runs just after the commit that ``wait_state`` sees: wait for its configure."""
    deadline = time.monotonic() + timeout
    while (cur := sync.current()) is None or cur.ctx is not c.app.state.ctx:
        assert time.monotonic() < deadline, "sync worker not started"
        time.sleep(0.005)
    return cur


def _on(home, root, **over):
    return make_client(home, cfg=replace(config_for(home), sync_dir=root, **over))


def test_s01_worker_syncs_after_delivery_and_s64_no_warning(home, root):
    with _on(home, root) as c:
        (cid,) = deliver(c)
        wait_synced(c, cid)
        st = c.get("/v1/status").json()
        assert st["sync_backlog"] == 0
        assert "SYNC_NOT_IMPLEMENTED" not in st.get("warnings", [])
        body = c.get(f"/v1/captures/{cid}").json()
        assert body["synced_at"].endswith("Z")  # S82
        assert sync.current() is not None and sync.current().ctx is c.app.state.ctx


def test_s17_s64_unset_sync_dir_no_thread(home):
    sync.shutdown()
    with make_client(home, cfg=config_for(home)) as c:
        deliver(c)
        assert sync.current() is None
        assert not any(t.name == "crate-sync" and t.is_alive() for t in threading.enumerate())
        st = c.get("/v1/status").json()
        assert st["sync_backlog"] == 0 and "SYNC_NOT_IMPLEMENTED" not in st["warnings"]


def test_s52_restart_scan_picks_up_old_unsynced(home):
    root = home / "Cloud" / "crate"  # absent during the first run
    with _on(home, root) as c:
        ids = deliver(c, 3)
        deadline = time.monotonic() + 5
        while not errors(c, "SYNC_DIR_INVALID"):  # after the quiet period
            assert time.monotonic() < deadline
            time.sleep(0.01)
        assert c.get("/v1/status").json()["sync_backlog"] == 3
    sync.shutdown()
    root.mkdir(parents=True)
    with _on(home, root) as c:  # restart: the first delivery starts the worker, whose scan finds all
        ids += deliver(c, 1)
        for cid in ids:
            wait_synced(c, cid)
        assert c.get("/v1/status").json()["sync_backlog"] == 0


def test_s60_errors_coalesced_and_in_status(home):
    root = home / "absent"
    with _on(home, root) as c:
        deliver(c, 5)
        deadline = time.monotonic() + 5
        while not errors(c, "SYNC_DIR_INVALID") and time.monotonic() < deadline:
            time.sleep(0.01)
        s = syncer(c, root)
        for _ in range(4):  # four more retry passes
            s.kick(rescan=True)
            s.tick()
        (e,) = errors(c, "SYNC_DIR_INVALID")  # one row, counted
        assert e["count"] >= 5
        st = c.get("/v1/status").json()
        assert st["sync_backlog"] == 5
        assert [x for x in st["last_errors"] if x["code"] == "SYNC_DIR_INVALID"][0]["count"] == e["count"]
        assert not root.exists()


def test_s21_s22_hung_copy_never_blocks_delivery_or_health(home, root, monkeypatch):
    gate = threading.Event()
    real = sync._write

    def hang(f, b):
        gate.wait(10)
        real(f, b)

    monkeypatch.setattr(sync, "_write", hang)
    with _on(home, root) as c:
        t0 = time.monotonic()
        ids = deliver(c, 3)  # the worker is stuck on the first file of the first capture
        assert time.monotonic() - t0 < 5
        assert c.get("/v1/health").status_code == 200
        assert c.get("/v1/status").json()["sync_backlog"] == 3  # DB not locked by the copy
        gate.set()
        for cid in ids:
            wait_synced(c, cid)


def test_s23_enqueue_is_constant_time_and_never_raises(home, root):
    sync.shutdown()
    t0 = time.perf_counter()
    for _ in range(1000):
        sync.enqueue("not-an-id")  # no worker
    assert (time.perf_counter() - t0) / 1000 < 0.005
    with _on(home, root) as c:
        deliver(c)
        cur = _worker(c)
        cur._next_scan = float("inf")
        t0 = time.perf_counter()
        for i in range(1000):
            sync.enqueue(f"bad-{i}")
            sync.configure(c.app.state.ctx)
        assert (time.perf_counter() - t0) / 1000 < 0.005
    sync.configure(None)  # never raises  # type: ignore[arg-type]


def test_worker_exits_when_store_closed(home, root):
    with _on(home, root) as c:
        deliver(c)
        cur = _worker(c)
        th = cur._thread
    cur.kick(rescan=True)  # store closed by the lifespan: the worker stops quietly
    th.join(3)
    assert not th.is_alive()


def test_new_app_replaces_worker(home, root):
    with _on(home, root) as c:
        deliver(c)
        first = _worker(c)
    with _on(home, root) as c:
        deliver(c)
        assert _worker(c) is not first and first._stopped.is_set()


# --- I: config and interface ------------------------------------------------------------------------------


def test_s83_sync_retry_s_config(home):
    state = home / "Library" / "Application Support" / "crate-capture"
    state.mkdir(parents=True)
    (state / "config.toml").write_text('sync_retry_s = 60\nsync_dir = "~/Google Drive/crate"\n')
    cfg = load_config({"HOME": str(home)})
    assert cfg.sync_retry_s == 60.0 and cfg.sync_dir == home / "Google Drive" / "crate"  # S80
    assert load_config({"HOME": str(home / "x")}).sync_retry_s == 300.0
    (state / "config.toml").write_text("sync_retry_s = -1\n")
    with pytest.raises(ConfigError):
        load_config({"HOME": str(home)})
    (state / "config.toml").write_text('sync_dir = "relative/crate"\n')
    with pytest.raises(ConfigError):
        load_config({"HOME": str(home)})


def test_s81_interface_kept():
    assert sync.IMPLEMENTED is True
    assert list(inspect.signature(sync.enqueue).parameters) == ["capture_id"]
    assert list(inspect.signature(sync.backlog).parameters) == ["conn", "cfg"]
    assert set(sync.CODES) == {"SYNC_FAILED", "SYNC_DIR_INVALID", "SYNC_SOURCE_MISSING"}


def test_a8_codes_registered_info():
    from crate_capture.scoring import REASONS

    for code in sync.CODES:
        assert REASONS[code].severity("system") == "info"


def test_s84_logs_ids_and_sizes_only(off_client, root, caplog):
    (cid,) = deliver(off_client)
    caplog.set_level("INFO", logger="crate_capture.sync")
    syncer(off_client, root).sync_capture(cid)
    (rec,) = [r for r in caplog.records if r.getMessage() == "capture synced"]
    assert rec.capture_id == cid and rec.bytes_copied > 0
    assert "Song" not in str(vars(rec)) and "Artist" not in str(vars(rec))


def test_s26_copy_waits_for_a_quiet_pipeline(off_client, root):
    (cid,) = deliver(off_client)
    ctx = off_client.app.state.ctx
    s = sync.Syncer(replace(ctx, cfg=replace(ctx.cfg, sync_dir=root)), quiet_s=0.2, max_defer_s=0.4)
    s.enqueue(cid)  # just delivered: wait quiet_s
    t0 = time.monotonic()
    assert s.sync_capture(cid) is sync.Outcome.OK
    assert 0.2 <= time.monotonic() - t0 < 0.4
    with ctx.store.tx() as conn:  # another capture waits for analysis: defer, but at most max_defer_s
        conn.execute("UPDATE captures SET synced_at=NULL WHERE capture_id=?", (cid,))
        conn.execute(
            "INSERT INTO captures(capture_id, state, sha256, dir, meta, created_at, updated_at)"
            " VALUES ('busy', 'received', '', '', '{}', 0, 0)"
        )
    t0 = time.monotonic()
    assert s.sync_capture(cid) is sync.Outcome.OK
    assert 0.4 <= time.monotonic() - t0 < 1.0


def test_s52_restart_drains_backlog_without_new_delivery(home):
    root = home / "Cloud" / "crate"  # absent during the first run
    with _on(home, root) as c:
        ids = deliver(c, 3)
    sync.shutdown()
    root.mkdir(parents=True)
    with _on(home, root) as c:  # restart, nothing recorded: the startup kick drains all 3
        for cid in ids:
            wait_synced(c, cid)
        assert c.get("/v1/status").json()["sync_backlog"] == 0
        assert c.get("/v1/ready").status_code == 200
