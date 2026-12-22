"""``POST /v1/analyze`` with the real child and fake models (test plan section I: T60-T84; R5, R1-9)."""

from __future__ import annotations

import dataclasses
import os
import threading
import time
import uuid
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from f12_helpers import SR, app_client, capture, clicks, pipeline, post, run_capture

from crate_capture.scoring import load_thresholds

TH = load_thresholds()


def req(path, region=None, rid=None) -> dict:
    body = {"request_id": rid or str(uuid.uuid4()), "path": str(path)}
    if region is not None:
        body["region"] = region
    return body


def write(path: Path, y: np.ndarray, sr: int = SR, fmt: str = "WAV", subtype: str = "PCM_24") -> Path:
    sf.write(str(path), np.stack([y, y], axis=1), sr, format=fmt, subtype=subtype)
    return path


def calls(count: Path) -> list[str]:
    return count.read_text().splitlines() if count.exists() else []


@pytest.fixture
def env(home, tmp_path):
    count = tmp_path / "calls.txt"
    with app_client(home, pipeline(models_args={"count_file": str(count)})) as c:
        c.count = count  # type: ignore[attr-defined]
        c.files = tmp_path / "live"  # type: ignore[attr-defined]
        c.files.mkdir()
        yield c


def test_t60_same_scorer_as_captures(env):
    y, _ = clicks(60)
    f = write(env.files / "loop.wav", y)
    a = env.post("/v1/analyze", json=req(f))
    assert a.status_code == 200, a.text
    meta, audio = capture(y, (0.0, 60.0), tracks=[(0.0, "a")])
    r = run_capture(env, meta, audio)["result"]
    ar = a.json()
    for dim in ("bpm", "key", "downbeat", "system"):
        assert ar[dim]["level"] == r[dim]["level"] and ar[dim]["reasons"] == r[dim]["reasons"], dim
    assert ar["bpm"]["warp_bpm"] == r["bpm"]["warp_bpm"] and ar["key"]["value"] == r["key"]["value"]
    assert ar["warp"] == r["warp"] and ar["level"] == r["level"] == "green"


def test_t61_region_in_cache_key(env):
    y, _ = clicks(0, pieces=[(45.0, 120.0), (45.0, 100.0)])
    f = write(env.files / "two.wav", y)
    a = env.post("/v1/analyze", json=req(f, {"start_s": 2.0, "end_s": 42.0})).json()
    b = env.post("/v1/analyze", json=req(f, {"start_s": 48.0, "end_s": 88.0})).json()
    assert round(a["bpm"]["warp_bpm"]) == 120 and round(b["bpm"]["warp_bpm"]) == 100


def test_t62_t64_t77_cache(env):
    y, _ = clicks(40)
    f = write(env.files / "c.wav", y)
    rid = str(uuid.uuid4())
    first = env.post("/v1/analyze", json=req(f, rid=rid))
    n = len(calls(env.count))
    t0 = time.monotonic()
    again = env.post("/v1/analyze", json=req(f, rid=rid))
    assert time.monotonic() - t0 < 0.1  # T64
    assert len(calls(env.count)) == n  # T77: one analysis
    assert again.json() == first.json() and again.json()["request_id"] == rid
    other = env.post("/v1/analyze", json=req(f)).json()
    assert other["request_id"] != rid  # echoed per request
    ctx = env.app.state.ctx
    ctx.thresholds = dataclasses.replace(ctx.thresholds, version="test-bump")  # T62
    bumped = env.post("/v1/analyze", json=req(f)).json()
    assert len(calls(env.count)) > n and bumped["analyzer_version"]["thresholds"] == "test-bump"


def test_t63_file_change_misses(env):
    y, _ = clicks(40)
    f = write(env.files / "e.wav", y)
    env.post("/v1/analyze", json=req(f))
    n = len(calls(env.count))
    write(f, clicks(40, bpm=100)[0])  # same size, new mtime / inode content
    r = env.post("/v1/analyze", json=req(f)).json()
    assert len(calls(env.count)) > n and round(r["bpm"]["warp_bpm"]) == 100


def test_t65_never_writes_near_the_file(env, home):
    y, _ = clicks(40)
    f = write(env.files / "ro.wav", y)
    before = (f.read_bytes(), f.stat().st_mtime_ns, sorted(os.listdir(env.files)))
    lib_before = sorted(p.name for p in (home / "Music/crate-capture/library").rglob("*"))
    assert env.post("/v1/analyze", json=req(f, {"start_s": 1.0, "end_s": 30.0})).status_code == 200
    assert (f.read_bytes(), f.stat().st_mtime_ns, sorted(os.listdir(env.files))) == before
    assert sorted(p.name for p in (home / "Music/crate-capture/library").rglob("*")) == lib_before
    with env.app.state.ctx.store.read() as conn:  # A12
        assert conn.execute("SELECT count(*) FROM captures").fetchone()[0] == 0


@pytest.mark.parametrize(
    "path,code",
    [
        ("relative/x.wav", "NOT_ABSOLUTE"),
        ("/a/../b.wav", "NOT_ABSOLUTE"),
        ("", "NOT_ABSOLUTE"),
        ("/a\x00b", "BAD_REQUEST"),
    ],
)
def test_t66_bad_paths(env, path, code):
    r = env.post("/v1/analyze", json={"request_id": str(uuid.uuid4()), "path": path})
    assert r.status_code == 400 and r.json()["error"]["code"] == code


def test_t71_null_path_400(env):
    r = env.post("/v1/analyze", json={"request_id": str(uuid.uuid4()), "path": None})
    assert r.status_code == 400 and r.json()["error"]["code"] == "BAD_REQUEST"
    assert env.post("/v1/analyze", json={"path": "/x.wav"}).status_code == 400


def test_t67_t68_t69_t83_files(env):
    y, _ = clicks(30)
    real = write(env.files / "real.wav", y)
    link = env.files / "link.wav"
    link.symlink_to(real)
    assert (
        env.post("/v1/analyze", json=req(env.files / "missing.wav")).json()["error"]["code"]
        == "FILE_NOT_FOUND"
    )
    assert env.post("/v1/analyze", json=req(env.files)).json()["error"]["code"] == "UNSUPPORTED_AUDIO"
    broken = env.files / "broken.wav"
    broken.symlink_to(env.files / "gone.wav")
    assert env.post("/v1/analyze", json=req(broken)).status_code == 404
    secret = env.files / "id_rsa"
    secret.write_text("-----BEGIN OPENSSH PRIVATE KEY-----\nSECRETBYTES\n")
    r = env.post("/v1/analyze", json=req(secret))
    assert r.status_code == 415 and "SECRET" not in r.text and "BEGIN" not in r.text
    fake = env.files / "text.wav"
    fake.write_text("hello")
    assert env.post("/v1/analyze", json=req(fake)).status_code == 415
    empty = env.files / "empty.wav"
    empty.write_bytes(b"")
    assert env.post("/v1/analyze", json=req(empty)).status_code == 415
    trunc = env.files / "trunc.wav"
    trunc.write_bytes(real.read_bytes()[:30])
    assert env.post("/v1/analyze", json=req(trunc)).status_code == 415
    a = env.post("/v1/analyze", json=req(link))
    b = env.post("/v1/analyze", json=req(real))
    assert a.status_code == b.status_code == 200 and a.json()["level"] == b.json()["level"]
    if os.geteuid() != 0:
        locked = write(env.files / "locked.wav", y)
        locked.chmod(0)
        try:
            assert env.post("/v1/analyze", json=req(locked)).status_code == 415
        finally:
            locked.chmod(0o644)


@pytest.mark.parametrize(
    "fmt,subtype,ok", [("AIFF", "PCM_24", True), ("FLAC", "PCM_24", True), ("OGG", "VORBIS", False)]
)
def test_t70_formats(env, fmt, subtype, ok):
    y, _ = clicks(40)
    f = write(env.files / f"x.{fmt.lower()}", y, fmt=fmt, subtype=subtype)
    r = env.post("/v1/analyze", json=req(f))
    if ok:
        assert r.status_code == 200 and r.json()["level"] in ("green", "yellow", "red")
    else:
        assert r.status_code == 415 and r.json()["error"]["code"] == "UNSUPPORTED_AUDIO"
        assert "WAV, AIFF and FLAC" in r.json()["error"]["message"]


@pytest.mark.parametrize(
    "region",
    [
        {"start_s": 10.0, "end_s": 10.0},
        {"start_s": 20.0, "end_s": 5.0},
        {"start_s": -1, "end_s": 5.0},
        {"start_s": 0, "end_s": 99.0},
    ],
)
def test_t73_bad_region_never_clamped(env, region):
    y, _ = clicks(30)
    f = write(env.files / "r.wav", y)
    r = env.post("/v1/analyze", json=req(f, region))
    assert r.status_code == 400 and r.json()["error"]["code"] == "BAD_REQUEST"


def test_t74_timeout_kills_child_next_request_works(home, tmp_path):
    pipe = pipeline(models_args={"sleep_s": 30, "trigger_peak": 0.7}, analyze_timeout_s=2.0)
    with app_client(home, pipe) as c:
        slow = write(tmp_path / "slow.wav", clicks(30, amp=0.95)[0])
        t0 = time.monotonic()
        r = c.post("/v1/analyze", json=req(slow))
        assert r.status_code == 504 and r.json()["error"] == {
            "code": "ANALYSIS_TIMEOUT",
            "message": r.json()["error"]["message"],
            "retryable": True,
        }
        assert time.monotonic() - t0 < 5
        pid = None
        time.sleep(0.5)
        ok = write(tmp_path / "ok.wav", clicks(30)[0])
        assert c.post("/v1/analyze", json=req(ok)).status_code == 200
        pid = pipe._child.pid
        assert pipe.stats["boots"] == 2  # the hung child was killed, a new one served the next request
        assert pid is not None
        assert c.post("/v1/analyze", json=req(slow)).status_code == 504  # nothing cached


def test_t75_priority_ahead_of_queued_captures(home, tmp_path):
    count = tmp_path / "calls.txt"
    pipe = pipeline(models_args={"sleep_s": 1.5, "trigger_peak": 0.7, "count_file": str(count)})
    with app_client(home, pipe) as c:
        running, raud = capture(clicks(40, amp=0.95)[0], (5.0, 35.0), tracks=[(0.0, "slow")])
        assert post(c, running, raud).status_code == 202
        deadline = time.monotonic() + 10
        while c.get(f"/v1/captures/{running['capture_id']}").json()["state"] != "analyzing":
            assert time.monotonic() < deadline
            time.sleep(0.02)
        queued = []
        for i in range(5):
            m, a = capture(clicks(40, first=0.01 * i)[0], (5.0, 35.0), tracks=[(0.0, f"q{i}")])
            assert post(c, m, a).status_code == 202
            queued.append(m["capture_id"])
        f = write(tmp_path / "live.wav", clicks(23)[0])
        r = c.post("/v1/analyze", json=req(f))
        assert r.status_code == 200
        for cid in [running["capture_id"], *queued]:
            for _ in range(500):
                if c.get(f"/v1/captures/{cid}").json()["state"] == "delivering":
                    break
                time.sleep(0.02)
        beats = [line for line in calls(count) if line.startswith("beat")]
        # job order: the running capture (30 s segment), then /analyze (23 s), then the 5 queued captures
        assert beats[1] == "beat 23.00", beats
        with c.app.state.ctx.store.read() as conn:
            n = conn.execute("SELECT count(*) FROM events WHERE type='capture.insert'").fetchone()[0]
        assert n == 6


def test_t76_concurrent_requests_and_uploads(env):
    files = [write(env.files / f"k{i}.wav", clicks(25, first=0.02 * i)[0]) for i in range(3)]
    out: list[int] = []

    def go(f):
        out.append(env.post("/v1/analyze", json=req(f)).status_code)

    ts = [threading.Thread(target=go, args=(f,)) for f in files]
    for t in ts:
        t.start()
    caps = []
    for i in range(2):
        m, a = capture(clicks(30, first=0.03 * i)[0], (2.0, 28.0), tracks=[(0.0, f"u{i}")])
        assert post(env, m, a).status_code == 202
        caps.append(m["capture_id"])
    for t in ts:
        t.join(30)
    assert out == [200, 200, 200]
    for cid in caps:
        run = env.get(f"/v1/captures/{cid}").json()
        deadline = time.monotonic() + 20
        while run["state"] != "delivering" and time.monotonic() < deadline:
            time.sleep(0.05)
            run = env.get(f"/v1/captures/{cid}").json()
        assert run["state"] == "delivering"
    with env.app.state.ctx.store.read() as conn:
        assert conn.execute("SELECT count(*) FROM events").fetchone()[0] == 2


def test_t78_good_file_can_be_green_no_audit(env):
    f = write(env.files / "g.wav", clicks(60)[0])
    r = env.post("/v1/analyze", json=req(f)).json()
    assert r["level"] == "green" and r["audit"] is False and r["calibrating"] == TH.calibrating
    assert "TIMELINE_MISSING" not in r["system"]["reasons"]


def test_t79_two_songs_hard_cut_not_green(env):
    y, _ = clicks(0, pieces=[(40.0, 120.0), (40.0, 93.0)])
    f = write(env.files / "mix.wav", y)
    r = env.post("/v1/analyze", json=req(f)).json()
    assert r["level"] != "green"


def test_t80_markers_relative_to_file_start(env):
    y, times = clicks(90)
    f = write(env.files / "region.wav", y)
    r = env.post("/v1/analyze", json=req(f, {"start_s": 30.3, "end_s": 70.0})).json()
    m0 = r["warp"]["markers"][0]["sample_time"]
    assert m0 >= 30.3 - 1e-6
    assert min(abs(t - m0) for t in times) < 0.002
    assert m0 - next(t for t in times if t >= 30.3) < 4 * 0.5 + 0.002  # within the first bar of the region
    assert r["segment"]["start_s"] == pytest.approx(30.3, abs=1e-3)
    assert r["warp"]["markers"][-1]["sample_time"] == pytest.approx(90.0, abs=1e-3)  # end of the file


def test_t72_long_file_segment_capped(env):
    f = write(env.files / "long.wav", clicks(240, sr=22050)[0], sr=22050)
    r = env.post("/v1/analyze", json=req(f)).json()
    seg = r["segment"]
    assert seg["end_s"] - seg["start_s"] == pytest.approx(120.0, abs=0.01)
    assert seg["start_s"] == pytest.approx(60.0, abs=0.01)


def test_t81_child_failure_red_prefix(home, tmp_path):
    pipe = pipeline(models_args={"crash": "segv", "trigger_peak": 0.7})
    with app_client(home, pipe) as c:
        f = write(tmp_path / "Bass loop.wav", clicks(30, amp=0.95)[0])
        r = c.post("/v1/analyze", json=req(f))
        assert r.status_code == 200
        body = r.json()
        assert body["level"] == "red" and "ANALYZER_UNAVAILABLE" in body["system"]["reasons"]
        assert body["display"]["clip_name"].startswith("? ")
        assert "?? BPM" not in body["display"]["clip_name"]
        assert body["warp"]["mode"] == "none"
        # not cached: a working file afterwards and the same file again both run
        assert c.post("/v1/analyze", json=req(f)).json()["level"] == "red"
        assert pipe.stats["boots"] >= 3


def test_t82_origin_and_host_guard(env):
    f = write(env.files / "o.wav", clicks(30)[0])
    assert env.post("/v1/analyze", json=req(f), headers={"Origin": "https://evil.example"}).status_code == 403
    assert env.post("/v1/analyze", json=req(f), headers={"Host": "evil"}).status_code == 421
    assert env.post("/v1/analyze", json=req(f)).status_code == 200


def test_t84_models_missing_503(home, tmp_path):
    with app_client(home, pipeline(models_args={"boot_error": "no weights"})) as c:
        f = write(tmp_path / "n.wav", clicks(30)[0])
        r = c.post("/v1/analyze", json=req(f))
        assert (
            r.status_code == 503
            and r.json()["error"]["code"] == "NOT_READY"
            and r.json()["error"]["retryable"]
        )


def test_analyze_cache_survives_restart(home, tmp_path):
    count = tmp_path / "calls.txt"
    f = write(tmp_path / "d.wav", clicks(30)[0])
    with app_client(home, pipeline(models_args={"count_file": str(count)})) as c:
        first = c.post("/v1/analyze", json=req(f)).json()
    n = len(calls(count))
    with app_client(home, pipeline(models_args={"count_file": str(count)})) as c:
        again = c.post("/v1/analyze", json=req(f)).json()
    assert len(calls(count)) == n
    assert {k: v for k, v in again.items() if k != "request_id"} == {
        k: v for k, v in first.items() if k != "request_id"
    }


def _cache_files(c) -> list[Path]:
    d = c.app.state.ctx.cfg.state_dir / "analyze-cache"
    return sorted(p for p in d.glob("*.json"))


def test_s4_disk_cache_lru_capped_and_orphans_dropped(home, tmp_path):
    """Review S4: the disk cache keeps at most N entries (LRU by use), and entries of another analyzer
    (an upgrade or a threshold change) are deleted on the next write instead of piling up forever."""
    files = [write(tmp_path / f"f{i}.wav", clicks(12, first=0.03 * i)[0]) for i in range(4)]
    with app_client(home, pipeline(disk_cache_max_entries=2, cache_size=1)) as c:
        d = c.app.state.ctx.cfg.state_dir / "analyze-cache"
        d.mkdir(parents=True, exist_ok=True)
        orphan = d / "0000000000000000-deadbeef.json"
        orphan.write_text('{"schema": "result/1"}')
        aid = c.pipe.analyzer_id()
        for f in files[:2]:
            assert c.post("/v1/analyze", json=req(f)).status_code == 200
            time.sleep(0.02)
        assert not orphan.exists()
        assert len(_cache_files(c)) == 2 and all(p.name.startswith(aid + "-") for p in _cache_files(c))
        # use f0 again from disk (cache_size=1 keeps only f1 in memory): it becomes the most recent
        c.pipe._cache.clear()
        before = {p.name: p.stat().st_mtime for p in _cache_files(c)}
        time.sleep(0.02)
        assert c.post("/v1/analyze", json=req(files[0])).status_code == 200
        key0 = c.pipe.cache_key(str(files[0].resolve()), files[0].stat(), None)
        assert (d / f"{aid}-{key0}.json").stat().st_mtime > before[f"{aid}-{key0}.json"]
        time.sleep(0.02)
        assert c.post("/v1/analyze", json=req(files[2])).status_code == 200  # evicts f1, not f0
        names = {p.name for p in _cache_files(c)}
        key1 = c.pipe.cache_key(str(files[1].resolve()), files[1].stat(), None)
        assert len(names) == 2 and f"{aid}-{key0}.json" in names and f"{aid}-{key1}.json" not in names


def test_s4_disk_cache_byte_cap(home, tmp_path):
    files = [write(tmp_path / f"b{i}.wav", clicks(12, first=0.03 * i)[0]) for i in range(3)]
    with app_client(home, pipeline(disk_cache_max_bytes=1)) as c:
        for f in files:
            assert c.post("/v1/analyze", json=req(f)).status_code == 200
        assert _cache_files(c) == []  # every entry is over a 1-byte cap: none is kept on disk


def test_s4_cache_caps_from_env(monkeypatch):
    monkeypatch.setenv("CRATE_ANALYZE_CACHE_MAX_ENTRIES", "7")
    monkeypatch.setenv("CRATE_ANALYZE_CACHE_MAX_BYTES", "1e6")
    p = pipeline()
    assert p.disk_cache_max_entries == 7 and p.disk_cache_max_bytes == 1_000_000
    d = pipeline(disk_cache_max_entries=3)
    assert d.disk_cache_max_entries == 3
    monkeypatch.delenv("CRATE_ANALYZE_CACHE_MAX_ENTRIES")
    monkeypatch.delenv("CRATE_ANALYZE_CACHE_MAX_BYTES")
    assert pipeline().disk_cache_max_entries == 500 and pipeline().disk_cache_max_bytes == 2_000_000_000


def test_s2_cache_key_covers_threshold_content_and_estimators_code(env, monkeypatch):
    """Review S2: a threshold edit without a version bump, or an estimator code change, is a cache miss."""
    y, _ = clicks(30)
    f = write(env.files / "s2.wav", y)
    env.post("/v1/analyze", json=req(f))
    n = len(calls(env.count))
    ctx = env.app.state.ctx
    ctx.thresholds = dataclasses.replace(  # same version string, different content
        ctx.thresholds,
        audit=dataclasses.replace(ctx.thresholds.audit, modulus=ctx.thresholds.audit.modulus + 1),
    )
    env.post("/v1/analyze", json=req(f))
    assert len(calls(env.count)) > n
    n = len(calls(env.count))
    pinned = dict(env.pipe._pinned()) | {"estimators_code": "changed"}
    monkeypatch.setattr(env.pipe, "_pinned_cache", pinned)
    env.pipe._analyzer_id = None
    env.pipe._cache.clear()
    env.post("/v1/analyze", json=req(f))
    assert len(calls(env.count)) > n


def test_s5_long_file_decodes_only_the_segment(tmp_path, monkeypatch):
    """Review S5: a long Live recording is not decoded whole; the child reads the <= 120 s segment only."""
    from crate_capture.worker import child as wchild
    from crate_capture.worker import fakes

    sr = 8000
    y, _ = clicks(400, sr=sr)  # 400 s
    f = write(tmp_path / "long.wav", y, sr=sr, subtype="PCM_16")
    reads: list[tuple] = []
    real_read = sf.read

    def spy(path, *a, **kw):
        reads.append((kw.get("start"), kw.get("stop"), kw.get("frames")))
        return real_read(path, *a, **kw)

    monkeypatch.setattr(sf, "read", spy)
    out = wchild.run_analyze({"path": str(f), "region": None}, fakes.clicks())
    assert out["ok"], out
    assert reads == [(140 * sr, 260 * sr, None)]  # the 120 s around the centre of 400 s
    assert out["clip_len_s"] == 400.0
    seg = out["plan"]["segment"]
    assert (seg["start_s"], seg["end_s"]) == (140.0, 260.0)
    assert out["plan"]["clip_offset_s"] == -140.0
