"""F16 copy correctness, atomicity, destination contents (test plan A, D, E, H)."""

from __future__ import annotations

import errno
import os
import re
import tracemalloc
from pathlib import Path

import pytest

from crate_capture import sync

from .helpers import deliver, dest, errors, lib_dir, row, sha, synced_at, syncer

FILES = ["clip.wav", "buffer.wav", "analysis-1.json", "meta.json"]


def _tree(p: Path) -> list[tuple]:
    out = []
    for f in sorted(p.rglob("*")):
        st = f.lstat()
        out.append((str(f.relative_to(p)), st.st_size, st.st_mtime_ns, st.st_mode))
    return out


def test_s01_s02_copies_every_file_same_layout_and_sha(off_client, root):
    (cid,) = deliver(off_client)
    s = syncer(off_client, root)
    assert s.sync_capture(cid) is sync.Outcome.OK
    src, dst = lib_dir(off_client, cid), dest(root, off_client, cid)
    assert dst.relative_to(root).parts == src.parts[-3:]  # YYYY/MM/<id>, as in the library
    assert sorted(p.name for p in dst.iterdir()) == sorted(FILES)
    for name in FILES:
        assert sha(dst / name) == sha(src / name)
    assert sha(dst / "buffer.wav") == row(off_client, cid)["sha256"]
    assert synced_at(off_client, cid) is not None
    with off_client.app.state.ctx.store.read() as conn:
        assert sync.backlog(conn, s.cfg) == 0


def test_s42_order_meta_json_last_and_s40_hidden_tmp(off_client, root, monkeypatch):
    (cid,) = deliver(off_client)
    seen = []
    real = sync._replace

    def spy(src, dst):
        assert re.match(rf"^\.{re.escape(dst.name)}\.{os.getpid()}\.[0-9a-f]{{12}}\.tmp$", src.name)
        assert src.parent == dst.parent and not dst.exists()  # same folder, final name only when complete
        seen.append(dst.name)
        real(src, dst)

    monkeypatch.setattr(sync, "_replace", spy)
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK
    assert seen == FILES


@pytest.mark.parametrize("where", ["write", "fsync_fatal", "replace"])
def test_s03_s05_s57_fault_leaves_no_file_no_tmp_not_synced(off_client, root, monkeypatch, where):
    (cid,) = deliver(off_client)
    if where == "write":  # flipped byte in flight
        monkeypatch.setattr(sync, "_write", lambda f, b: f.write(bytes([b[0] ^ 1]) + b[1:]))
    elif where == "fsync_fatal":  # disk full surfaces on write

        def full(f, b):
            raise OSError(errno.ENOSPC, "No space left on device")

        monkeypatch.setattr(sync, "_write", full)
    else:

        def eio(a, b):
            raise OSError(errno.EIO, "I/O error")

        monkeypatch.setattr(sync, "_replace", eio)
    s = syncer(off_client, root)
    assert s.sync_capture(cid) is sync.Outcome.FAILED
    dst = dest(root, off_client, cid)
    assert [p.name for p in dst.iterdir()] == []  # first file failed: nothing, no tmp
    assert synced_at(off_client, cid) is None
    (e,) = errors(off_client, "SYNC_FAILED")
    assert e["capture_id"] == cid
    monkeypatch.undo()
    assert s.sync_capture(cid) is sync.Outcome.OK  # retried later: fine


def test_s43_fsync_unsupported_is_not_fatal(off_client, root, monkeypatch):
    (cid,) = deliver(off_client)

    def nofsync(fd):
        raise OSError(errno.ENOTSUP, "not supported")

    monkeypatch.setattr(sync, "_fsync", nofsync)
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK


def test_s04_buffer_must_match_recorded_sha(off_client, root):
    (cid,) = deliver(off_client)
    with off_client.app.state.ctx.store.tx() as conn:
        conn.execute("UPDATE captures SET sha256='00' WHERE capture_id=?", (cid,))
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.FAILED
    assert not (dest(root, off_client, cid) / "buffer.wav").exists()
    assert "recorded sha256" in errors(off_client, "SYNC_FAILED")[0]["message"]


def test_s06_source_changed_during_copy(off_client, root, monkeypatch):
    (cid,) = deliver(off_client)
    clip = lib_dir(off_client, cid) / "clip.wav"

    def touch(f, b):
        f.write(b)
        st = clip.stat()
        os.utime(clip, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))

    monkeypatch.setattr(sync, "_write", touch)
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.FAILED
    assert "changed while" in errors(off_client, "SYNC_FAILED")[0]["message"]


def test_s08_large_file_streamed_not_in_ram(off_client, root):
    (cid,) = deliver(off_client)
    big = lib_dir(off_client, cid) / "analysis-9.json"
    with open(big, "wb") as f:  # sparse 64 MB
        f.truncate(64 * 1024 * 1024)
    tracemalloc.start()
    try:
        assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 16 * 1024 * 1024
    assert sha(dest(root, off_client, cid) / "analysis-9.json") == sha(big)


def test_s08_empty_and_one_byte_files(off_client, root):
    (cid,) = deliver(off_client)
    d = lib_dir(off_client, cid)
    (d / "analysis-2.json").write_bytes(b"")
    (d / "analysis-3.json").write_bytes(b"x")
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK
    dst = dest(root, off_client, cid)
    assert (dst / "analysis-2.json").read_bytes() == b"" and (dst / "analysis-3.json").read_bytes() == b"x"


@pytest.mark.parametrize(
    "d",
    ["/lib/2026/12/../../etc", "/lib/2026/13/{cid}", "/lib/26/12/{cid}", "/lib/2026/12/other", "/{cid}"],
)
def test_s09_layout_is_validated(d):
    cid = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"
    with pytest.raises(sync.SyncError):
        sync._layout(cid, Path(d.format(cid=cid)))
    with pytest.raises(sync.SyncError):
        sync._layout("../x", Path("/lib/2026/12/../x"))
    assert sync._layout(cid, Path(f"/lib/2026/12/{cid}"))[1] == ("2026", "12", cid)


def test_s30_s31_library_never_written_even_read_only(off_client, root, home):
    (cid,) = deliver(off_client)
    lib = off_client.app.state.ctx.library.root
    before = _tree(lib)
    for p in [lib, *lib.rglob("*")]:
        p.chmod(p.stat().st_mode & ~0o222)
    try:
        assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK
    finally:
        for p in [lib, *lib.rglob("*")]:
            p.chmod(p.stat().st_mode | 0o200)
    after = _tree(lib)
    assert [(n, s, m) for n, s, m, _ in before] == [(n, s, m) for n, s, m, _ in after]


def test_s32_optional_files_missing_still_syncs(off_client, root):
    (cid,) = deliver(off_client)
    d = lib_dir(off_client, cid)
    (d / "clip.wav").unlink()
    (d / "analysis-1.json").unlink()
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK
    assert sorted(p.name for p in dest(root, off_client, cid).iterdir()) == ["buffer.wav", "meta.json"]


@pytest.mark.parametrize("gone", ["buffer.wav", "meta.json", "<dir>"])
def test_s33_source_missing_gives_up_after_three_passes(off_client, root, gone):
    (cid,) = deliver(off_client)
    d = lib_dir(off_client, cid)
    if gone == "<dir>":
        for p in d.iterdir():
            p.unlink()
        d.rmdir()
    else:
        (d / gone).unlink()
    s = syncer(off_client, root)
    for _ in range(5):
        s.kick(rescan=True)
        s.tick()
    assert s.attempts[cid] == 3
    assert synced_at(off_client, cid) is None
    (e,) = errors(off_client, "SYNC_SOURCE_MISSING")
    assert e["count"] == 3 and "gave up" in e["message"]
    with off_client.app.state.ctx.store.read() as conn:
        assert sync.backlog(conn, s.cfg) == 1  # stays visible


def test_s41_leftover_tmp_swept_conflict_copies_kept(off_client, root):
    (cid,) = deliver(off_client)
    dst = dest(root, off_client, cid)
    dst.mkdir(parents=True)
    stale = dst / f".buffer.wav.4242.{'ab' * 6}.tmp"
    stale.write_bytes(b"partial")
    conflict = dst / "clip (1).wav"
    conflict.write_bytes(b"cloud conflict copy")
    user = dst / ".notes.tmp"
    user.write_bytes(b"not ours")
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK
    assert not stale.exists()
    assert conflict.read_bytes() == b"cloud conflict copy" and user.exists()  # S72: not ours, not touched


def test_s55_s70_identical_destination_not_rewritten(off_client, root):
    (cid,) = deliver(off_client)
    s = syncer(off_client, root)
    assert s.sync_capture(cid) is sync.Outcome.OK
    dst = dest(root, off_client, cid)
    mtimes = {p.name: p.stat().st_mtime_ns for p in dst.iterdir()}
    assert s.sync_capture(cid) is sync.Outcome.SKIPPED  # already synced
    with off_client.app.state.ctx.store.tx() as conn:  # e.g. killed between the last rename and the commit
        conn.execute("UPDATE captures SET synced_at=NULL WHERE capture_id=?", (cid,))
    assert s.sync_capture(cid) is sync.Outcome.OK
    assert {p.name: p.stat().st_mtime_ns for p in dst.iterdir()} == mtimes
    assert synced_at(off_client, cid) is not None


def test_s71_different_destination_replaced(off_client, root):
    (cid,) = deliver(off_client)
    dst = dest(root, off_client, cid)
    dst.mkdir(parents=True)
    src = lib_dir(off_client, cid) / "buffer.wav"
    (dst / "buffer.wav").write_bytes(b"\0" * src.stat().st_size)  # same size, other bytes
    (dst / "clip.wav").write_bytes(b"truncated")
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.OK
    assert sha(dst / "buffer.wav") == sha(src)
    assert sha(dst / "clip.wav") == sha(src.parent / "clip.wav")


@pytest.mark.skipif(os.geteuid() == 0, reason="root ignores permissions")
def test_s14_s75_unwritable_destination(off_client, root):
    a, b = deliver(off_client, 2)
    dst = dest(root, off_client, a)
    dst.mkdir(parents=True)
    dst.chmod(0o555)
    try:
        s = syncer(off_client, root)
        s.kick(rescan=True)
        s.tick()
        assert synced_at(off_client, a) is None
        assert synced_at(off_client, b) is not None  # S56: one bad capture does not starve the others
        assert errors(off_client, "SYNC_FAILED")[0]["capture_id"] == a
    finally:
        dst.chmod(0o755)


@pytest.mark.skipif(os.geteuid() == 0, reason="root ignores permissions")
def test_s14_unwritable_root(off_client, root):
    deliver(off_client, 3)
    root.chmod(0o555)
    try:
        s = syncer(off_client, root)
        s.tick()
        assert sum(s.attempts.values()) == 1  # S2: stops the pass once
    finally:
        root.chmod(0o755)
    assert list(root.iterdir()) == []
    (e,) = errors(off_client, "SYNC_DIR_INVALID")
    assert "not writable" in e["message"] and e["count"] == 1
    assert not errors(off_client, "SYNC_FAILED")


@pytest.mark.parametrize("level", [0, 1, 2])
def test_s1_symlink_below_root_refused(off_client, root, home, level):
    (cid,) = deliver(off_client)
    outside = home / "outside"
    outside.mkdir()
    rel = dest(root, off_client, cid).relative_to(root).parts
    parent = root.joinpath(*rel[:level])
    parent.mkdir(parents=True, exist_ok=True)
    (parent / rel[level]).symlink_to(outside, target_is_directory=True)
    assert syncer(off_client, root).sync_capture(cid) is sync.Outcome.DIR_INVALID
    assert list(outside.rglob("*")) == []
    assert synced_at(off_client, cid) is None
    assert "symlink" in errors(off_client, "SYNC_DIR_INVALID")[0]["message"]


def test_s1_symlinked_root_allowed(off_client, home):
    (cid,) = deliver(off_client)
    real = home / "CloudStorage" / "Dropbox" / "crate"
    real.mkdir(parents=True)
    link = home / "Dropbox"
    link.symlink_to(home / "CloudStorage" / "Dropbox", target_is_directory=True)
    assert syncer(off_client, link / "crate").sync_capture(cid) is sync.Outcome.OK
    assert (dest(real, off_client, cid) / "meta.json").is_file()
