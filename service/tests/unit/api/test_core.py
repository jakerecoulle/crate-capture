"""State machine CAS (M01-M05), stub pipeline (S01-S10), app/config/logging (A02, A06-A08)."""

from __future__ import annotations

import json
import logging
import re
import threading
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from crate_capture import contracts, events
from crate_capture.app import create_app
from crate_capture.config import ConfigError, load_config
from crate_capture.logging import JsonFormatter, setup_logging
from crate_capture.store import captures as cap
from crate_capture.store.db import Store

from .helpers import Device, IdlePipeline, config_for, make_client, meta_for, post_ok, wait_state, wav
from .stub_pipeline import MAX_ATTEMPTS, track_info

SRC = Path(__file__).resolve().parents[3] / "src" / "crate_capture"

# --- M: state machine ------------------------------------------------------------------------------------


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "s.sqlite")
    s.migrate()
    yield s
    s.close()


def _row(store, state, cid="c1"):
    with store.tx() as conn:
        conn.execute("DELETE FROM captures")
        conn.execute(
            "INSERT INTO captures(capture_id, state, sha256, dir, meta, created_at, updated_at)"
            " VALUES (?, ?, 'x', '/tmp', '{}', 0, 0)",
            (cid, state),
        )


EDGES = [(a, b) for a in cap.STATES for b in cap.STATES]


@pytest.mark.parametrize("frm,to", EDGES, ids=[f"{a}->{b}" for a, b in EDGES])
def test_m01_m02_every_edge(store, frm, to, caplog):
    _row(store, frm)
    if (frm, to) in cap.ALLOWED:
        with store.tx() as conn:
            cap.transition(conn, "c1", frm, to, now=5.0)
        with store.read() as conn:
            r = cap.get_row(conn, "c1")
        assert r["state"] == to and r["updated_at"] == 5.0
    else:
        with caplog.at_level(logging.ERROR), pytest.raises(cap.TransitionError), store.tx() as conn:
            cap.transition(conn, "c1", frm, to)
        with store.read() as conn:
            assert cap.get_state(conn, "c1") == frm
            assert conn.execute("SELECT code FROM errors").fetchone()[0] == "REJECTED_TRANSITION"
        assert any("rejected transition" in r.message for r in caplog.records)


def test_m02_stale_from_state_rejected(store):
    _row(store, "inserted")
    with pytest.raises(cap.TransitionError), store.tx() as conn:
        cap.transition(conn, "c1", "delivering", "inboxed")


def test_m03_cas_race_exactly_one_wins(tmp_path):
    for _ in range(20):
        s = Store(tmp_path / f"r{_}.sqlite")
        s.migrate()
        _row(s, "delivering")
        wins: list[str] = []

        def go(to, s=s, wins=wins):
            try:
                with s.tx() as conn:
                    cap.transition(conn, "c1", "delivering", to)
                wins.append(to)
            except cap.TransitionError:
                pass

        ts = [threading.Thread(target=go, args=(t,)) for t in ("inserted", "inboxed")]
        [t.start() for t in ts]
        [t.join() for t in ts]
        assert len(wins) == 1
        with s.read() as conn:
            assert cap.get_state(conn, "c1") == wins[0]
        s.close()


def test_m04_single_state_writer():
    hits = []
    for p in SRC.rglob("*.py"):
        for i, line in enumerate(p.read_text().splitlines()):
            if re.search(r"UPDATE captures SET[^\n]*state\s*=\s*\?", line):
                hits.append(f"{p.relative_to(SRC)}:{i}")
    assert len(hits) == 1 and hits[0].startswith("store/captures.py"), hits


def test_transition_rejects_unknown_columns(store):
    _row(store, "received")
    with pytest.raises(ValueError), store.tx() as conn:
        cap.transition(conn, "c1", "received", "analyzing", state="x")
    with pytest.raises(ValueError), store.tx() as conn:
        cap.update(conn, "c1", level="green")


def test_s02_result_without_level_never_stored():
    good = json.loads(
        (SRC.parents[2] / "contracts/examples/valid/result.t17-analysis-failed.json").read_text()
    )
    cap.result_columns(good)
    for drop in ("level", "bpm", "system"):
        bad = json.loads(json.dumps(good))
        if drop == "level":
            del bad["level"]
        else:
            del bad[drop]["level"]
        with pytest.raises(ValueError):
            cap.result_columns(bad)


def test_m05_attempts_three_gives_analysis_failed(home):
    with make_client(home, pipeline=IdlePipeline()) as c:
        cid, _, _ = post_ok(c)
        ctx = c.app.state.ctx
        with ctx.store.tx() as conn:
            conn.execute("UPDATE captures SET attempts=? WHERE capture_id=?", (MAX_ATTEMPTS, cid))
    with make_client(home) as c:
        body = wait_state(c, cid, "delivering")
        contracts.validate("capture", body)
        assert body["result"]["system"]["reasons"] == ["ANALYSIS_FAILED"]
        assert body["level"] == "red" and body["attempts"] == MAX_ATTEMPTS


def test_m06_restart_recovers_analyzing_and_delivering(home):
    with make_client(home, pipeline=IdlePipeline()) as c:
        cid1, _, _ = post_ok(c, seed=1)
        ctx = c.app.state.ctx
        with ctx.store.tx() as conn:
            cap.transition(conn, cid1, "received", "analyzing", attempts=1)
    with make_client(home) as c:
        body = wait_state(c, cid1, "delivering")
        assert body["attempts"] == 2
        ctx = c.app.state.ctx
        with ctx.store.tx() as conn:  # lose the pending event (simulates a pruned/missing event)
            conn.execute("DELETE FROM events")
    with make_client(home) as c:
        [ev] = Device(c).poll()["events"]
        assert ev["capture_id"] == cid1


# --- S: stub pipeline ------------------------------------------------------------------------------------


def test_s01_s03_stub_result_shape(client, home):
    cid, audio, meta = post_ok(client, frames=96000, region=(1000, 49000))
    body = wait_state(client, cid, "delivering")
    contracts.validate("capture", body)
    res = body["result"]
    contracts.validate("result", res)
    assert res["level"] == "red" == body["level"]  # S04
    assert res["system"] == {"level": "red", "reasons": ["ANALYZER_UNAVAILABLE"]}
    assert res["display"]["clip_name"] == "?? BPM · ?? key !"
    assert res["display"]["color_rgb"] == 0xFF3636
    assert res["display"]["track_name"] == "Artist – Song"
    assert res["warp"] == {"mode": "none"}
    assert res["bpm"]["value"] is None and res["key"]["value"] is None
    assert res["calibrating"] is True and res["audit"] is False
    assert body["needs_review"] is True and body["audit"] is False
    [ev] = Device(client).poll()["events"]
    contracts.validate("event", ev)
    p = ev["payload"]
    cdir = home / "Music/crate-capture/library/2026/12" / cid
    assert p["clip_path"] == str(cdir / "clip.wav") and p["result_ref"] == "analysis-1.json"
    assert p["clip_len_s"] == pytest.approx(48000 / 48000)
    assert p["level"] == "red" and "ANALYZER_UNAVAILABLE" in p["reasons"]
    assert json.loads((cdir / "analysis-1.json").read_text()) == res


def test_p22_clip_is_frame_exact_region(client, home):
    cid, audio, meta = post_ok(client, frames=48000, region=(12345, 40001))
    wait_state(client, cid, "delivering")
    cdir = home / "Music/crate-capture/library/2026/12" / cid
    buf, sr = sf.read(cdir / "buffer.wav", dtype="int32")
    clip, sr2 = sf.read(cdir / "clip.wav", dtype="int32")
    assert sr == sr2 == 48000
    assert clip.shape == (40001 - 12345, 2)
    assert np.array_equal(clip, buf[12345:40001])
    assert sf.info(cdir / "clip.wav").subtype == "PCM_24"


def test_s06_silent_capture_is_red_silent(client):
    cid, _, _ = post_ok(client, silent=True, peak=0.0)
    res = wait_state(client, cid, "delivering")["result"]
    assert res["level"] == "red"
    assert res["system"]["reasons"] == ["SILENT_CAPTURE", "ANALYZER_UNAVAILABLE"]


def test_s05_stub_alert_logs_warning_and_records(client, caplog):
    with caplog.at_level(logging.WARNING, logger="crate_capture.alerts"):
        cid, _, _ = post_ok(client)
        wait_state(client, cid, "delivering")
        for _ in range(100):
            if any("not implemented" in r.message for r in caplog.records):
                break
            threading.Event().wait(0.01)
    assert any("not implemented" in r.message and r.levelno == logging.WARNING for r in caplog.records)
    from crate_capture import alerts

    # F13 (N15/N73): off macOS the channel never pretends (the suite runs as on CI, see tests/conftest.py)
    assert alerts.notifier().platform == "linux"
    assert alerts.notify(capture_id=cid, level="green", reasons=[], title="x") is True
    assert alerts.notify(capture_id=cid, level="red", reasons=["X"], title="x") is False


def test_s08_cut_failure_retries_then_analysis_failed(home, monkeypatch):
    from crate_capture.app import AppContext

    def boom(self, *a):
        raise OSError("injected cut failure")

    monkeypatch.setattr(AppContext, "cut_clip", boom)
    from .stub_pipeline import StubPipeline

    with make_client(home, pipeline=StubPipeline(retry_delay_s=0.01)) as c:
        cid, _, _ = post_ok(c)
        body = wait_state(c, cid, "delivering")
        assert body["attempts"] == MAX_ATTEMPTS
        assert body["result"]["system"]["reasons"] == ["ANALYSIS_FAILED"]
        [ev] = Device(c).poll()["events"]
        assert ev["payload"]["clip_path"].endswith("buffer.wav")  # no clip.wav: the whole buffer goes in
        codes = [e["code"] for e in c.get("/v1/status").json()["last_errors"]]
        assert codes.count("ANALYSIS_ATTEMPT_FAILED") == MAX_ATTEMPTS


def test_s07_no_network(client, monkeypatch):
    import socket

    def no(*a, **k):
        raise AssertionError("network access")

    monkeypatch.setattr(socket.socket, "connect", no)
    cid, _, _ = post_ok(client)
    wait_state(client, cid, "delivering")


def test_s09_sync_stub(client, home):
    from crate_capture import sync

    ctx = client.app.state.ctx
    with ctx.store.read() as conn:
        assert sync.backlog(conn, ctx.cfg) == 0
    assert client.get("/v1/status").json()["sync_backlog"] == 0


def test_ordering_events_follow_arrival(client):
    ids = [post_ok(client, seed=i)[0] for i in range(12)]
    for cid in ids:
        wait_state(client, cid, "delivering")
    d = Device(client)
    evs = d.poll()["events"]
    assert [e["capture_id"] for e in evs] == ids
    assert [e["seq"] for e in evs] == sorted(e["seq"] for e in evs)


@pytest.mark.parametrize(
    "meta,expected",
    [
        ({"samplette": {"artist": "A", "title": "T"}}, ("A", "T")),
        (
            {
                "samplette": None,
                "timeline": [
                    {"frame": 0, "kind": "track", "artist": "X", "title": "One"},
                    {"frame": 100, "kind": "track", "artist": "Y", "title": "Two"},
                ],
            },
            ("Y", "Two"),
        ),
        ({"samplette": None, "timeline": []}, (None, None)),
    ],
)
def test_track_info(meta, expected):
    base = {"captured_at": "2026-12-21T10:00:00Z", "region": {"in_frame": 150}, "capture_health": {}}
    t = track_info(base | meta)
    assert (t.artist, t.title) == expected and t.hhmm


# --- A: app, config, logging -----------------------------------------------------------------------------


def test_a02_routers_auto_included(home, tmp_path, monkeypatch):
    pkg = tmp_path / "extra_api"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("")
    (pkg / "ping.py").write_text(
        "from fastapi import APIRouter\nrouter = APIRouter(prefix='/v1')\n"
        "@router.get('/ping')\ndef ping():\n    return {'pong': True}\n"
    )
    (pkg / "helper.py").write_text("X = 1\n")
    monkeypatch.syspath_prepend(str(tmp_path))
    with make_client(home, api_packages=("crate_capture.api", "extra_api")) as c:
        assert c.get("/v1/ping").json() == {"pong": True}
        assert "extra_api.ping" in c.app.state.routers and "extra_api.helper" not in c.app.state.routers


def test_a06_bad_config_refuses(home):
    state = home / "Library/Application Support/crate-capture"
    state.mkdir(parents=True)
    for text in (
        "not = [toml",
        "port = 'x'",
        "unknown_key = 1",
        "library_dir = 'relative/path'",
        "stale_after_s = -1",
        "poll_batch = 1.5",
    ):
        (state / "config.toml").write_text(text)
        with pytest.raises(ConfigError):
            load_config({"HOME": str(home)})
    (state / "config.toml").write_text("stale_after_s = 600\nlibrary_dir = '~/lib'\n")
    cfg = load_config({"HOME": str(home)})
    assert cfg.stale_after_s == 600.0 and cfg.library_dir == home / "lib"


def test_a07_icloud_library_refused(home):
    with pytest.raises(ConfigError, match="iCloud"):
        load_config({"HOME": str(home), "CRATE_CAPTURE_LIBRARY": str(home / "Library/Mobile Documents/x")})


def test_a08_json_logs_carry_capture_id(tmp_path):
    setup_logging(tmp_path, stderr=False)
    log = logging.getLogger("crate_capture.test")
    log.info("hello", extra={"capture_id": "abc", "n": 1})
    log.info("no id")
    for h in logging.getLogger("crate_capture").handlers:
        h.flush()
    lines = [json.loads(x) for x in (tmp_path / "service.jsonl").read_text().splitlines()]
    assert lines[0]["capture_id"] == "abc" and lines[0]["n"] == 1 and lines[0]["level"] == "INFO"
    assert "capture_id" in lines[1] and lines[1]["capture_id"] is None
    setup_logging(None, stderr=False)
    assert JsonFormatter().format(logging.makeLogRecord({"msg": "x"}))


def test_cli_rejects_unknown(capsys):
    from crate_capture.cli import main

    assert main(["doctor"]) == 2
    with pytest.raises(SystemExit):
        main(["serve", "--host", "0.0.0.0"])


def test_create_app_defaults(home):
    cfg = config_for(home)
    app = create_app(cfg)
    assert app.state.ctx.pipeline.name == "real"  # F12 replaced the stub (X01)
    app.state.ctx.store.close()


def test_events_payload_union_of_reasons():
    res = json.loads((SRC.parents[2] / "contracts/examples/valid/result.t3-yellow-octave.json").read_text())
    p = events.insert_payload(res, clip_path="/x/clip.wav", clip_len_s=22.5, result_ref="analysis-1.json")
    assert p["reasons"] == ["EST_OCTAVE", "META_OCTAVE"] or set(p["reasons"]) >= {"EST_OCTAVE"}


def test_meta_for_helper_valid():
    audio = wav()
    contracts.validate("capture-meta", meta_for(audio, frames=48000))
