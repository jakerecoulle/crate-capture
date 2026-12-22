"""F6 review R1 fixes: B1 (queue never blocks), S1, S3 (ALERT_FAILED coalesced), N1, N3, N4, N6."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from crate_capture import contracts, events
from crate_capture.app import AlreadyRunning, create_app
from crate_capture.pipeline_stub import StubPipeline
from crate_capture.scoring import REASONS
from crate_capture.store import captures as cap

from .helpers import BASE, Device, IdlePipeline, config_for, make_client, post_ok, wait_state


def _cdir(home: Path, cid: str) -> Path:
    return home / "Music/crate-capture/library/2026/12" / cid


@pytest.mark.parametrize("damage", ["delete", "corrupt", "truncate"])
def test_b1_unreadable_buffer_goes_red_and_queue_moves_on(home, damage):
    with make_client(home, pipeline=IdlePipeline()) as c:
        a = post_ok(c, seed=1)[0]
        b = post_ok(c, seed=2)[0]
    buf = _cdir(home, a) / "buffer.wav"
    if damage == "delete":
        buf.unlink()
    elif damage == "corrupt":
        buf.write_bytes(b"garbage" * 100)
    else:
        buf.write_bytes(buf.read_bytes()[:1000])
    with make_client(home, pipeline=StubPipeline(retry_delay_s=0.01)) as c:
        body_a = wait_state(c, a, "delivering")
        body_b = wait_state(c, b, "delivering")
        contracts.validate("capture", body_a)
        assert body_a["level"] == "red" and body_a["needs_review"] is True
        assert body_a["last_error"]["code"] == "BUFFER_UNREADABLE"
        assert body_a["result"]["system"] == {"level": "red", "reasons": ["BUFFER_UNREADABLE"]}
        assert REASONS["BUFFER_UNREADABLE"].severity("system") == "red"
        assert body_a["attempts"] == 1  # unrecoverable: finalised at once, not retried
        assert body_b["result"]["system"]["reasons"] == ["ANALYZER_UNAVAILABLE"]
        evs = Device(c).poll()["events"]
        assert [e["capture_id"] for e in evs] == [a, b]  # the red one is delivered (Inbox when stale)
        for e in evs:
            contracts.validate("event", e)
        assert evs[0]["payload"]["clip_len_s"] == pytest.approx(12000 / 48000)  # from the meta region
        codes = [e["code"] for e in c.get("/v1/status").json()["last_errors"]]
        assert "BUFFER_UNREADABLE" in codes
        assert c.get("/v1/status").json()["needs_review"]["red"] == 2
        assert c.get("/v1/ready").status_code == 200


def test_b1_final_failure_never_reads_audio(home):
    """attempts == 3 with buffer.wav and clip.wav gone: still finalised (red ANALYSIS_FAILED)."""
    with make_client(home, pipeline=IdlePipeline()) as c:
        a = post_ok(c)[0]
        ctx = c.app.state.ctx
        with ctx.store.tx() as conn:
            conn.execute("UPDATE captures SET attempts=3 WHERE capture_id=?", (a,))
    (_cdir(home, a) / "buffer.wav").unlink()
    _cdir(home, a).chmod(0o500)  # analysis-<n>.json cannot be written either
    try:
        with make_client(home) as c:
            body = wait_state(c, a, "delivering")
            assert body["result"]["system"]["reasons"] == ["ANALYSIS_FAILED"]
            assert body["last_error"]["code"] == "ANALYSIS_FAILED"
            contracts.validate("event", Device(c).poll()["events"][0])
    finally:
        _cdir(home, a).chmod(0o700)


def test_b1_ready_degraded_while_a_capture_is_stuck(home):
    cfg = config_for(home, stuck_after_s=0.2)
    with make_client(home, cfg=cfg, pipeline=IdlePipeline()) as c:
        assert c.get("/v1/ready").status_code == 200
        post_ok(c)
        time.sleep(0.3)
        r = c.get("/v1/ready")
        assert r.status_code == 503
        contracts.validate("error", r.json())
        assert "queue" in r.json()["error"]["message"]
        assert r.json()["checks"]["queue"]["detail"].startswith("degraded")
        c.app.state.ctx.last_progress = time.monotonic()  # the pipeline just finished something
        assert c.get("/v1/ready").status_code == 200


def test_s1_ingest_reasons_are_set_at_ingest(home):
    """Contract F12 inherits: SILENT_CAPTURE is decided at ingest, before any pipeline runs."""
    with make_client(home, pipeline=IdlePipeline()) as c:
        silent = post_ok(c, silent=True, peak=0.0)[0]
        loud = post_ok(c, seed=3)[0]
        ctx = c.app.state.ctx
        with ctx.store.read() as conn:
            got = dict(conn.execute("SELECT capture_id, ingest_reasons FROM captures").fetchall())
    assert json.loads(got[silent]) == ["SILENT_CAPTURE"] and json.loads(got[loud]) == []
    assert cap.ingest_reasons({"capture_health": {"peak": 0}}) == ["SILENT_CAPTURE"]
    assert cap.ingest_reasons({"capture_health": {"peak": None}}) == []
    # F3b: silent region + dead input at mark out → CAPTURE_NO_INPUT as well
    dead = {"no_input": True, "reason": "SILENT", "silent_s": 114.0, "sound_s": 0, "empty_quanta": 0}
    both = ["SILENT_CAPTURE", "CAPTURE_NO_INPUT"]
    assert cap.ingest_reasons({"capture_health": {"peak": 0, "input": dead}}) == both
    live = {**dead, "no_input": False, "reason": None, "silent_s": 1.0}
    assert cap.ingest_reasons({"capture_health": {"peak": 0, "input": live}}) == ["SILENT_CAPTURE"]
    # review B2: audio in the region is never flagged, whatever the meter said
    empty = {"no_input": True, "reason": "EMPTY_INPUT", "silent_s": 4, "sound_s": 3, "empty_quanta": 40}
    assert cap.ingest_reasons({"capture_health": {"peak": 0.4, "input": empty}}) == []


def test_s3_alert_failed_is_one_row_with_a_count(client):
    ids = [post_ok(client, seed=i)[0] for i in range(4)]
    for cid in ids:
        wait_state(client, cid, "delivering")
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        errs = client.get("/v1/status").json()["last_errors"]
        if errs and errs[0]["count"] == 4:
            break
        time.sleep(0.02)
    client.app.state.ctx.record_error("INGEST_FAILED", "x")
    st = client.get("/v1/status").json()
    contracts.validate("status", st)
    alert = [e for e in st["last_errors"] if e["code"] == "ALERT_FAILED"]
    assert len(alert) == 1 and alert[0]["count"] == 4 and alert[0]["first_at"] <= alert[0]["at"]
    assert alert[0]["capture_id"] == ids[-1]
    assert st["last_errors"][0]["code"] == "INGEST_FAILED"


def test_n1_payload_without_clip_len_raises():
    row = {"capture_id": "x", "result": "{}", "dir": "/tmp", "clip_len_s": None, "result_ref": "a"}
    with pytest.raises(ValueError, match="clip_len_s"):
        events.payload_for(row)


@pytest.mark.parametrize("site,code", [("cross-site", 403), ("same-site", 403), ("none", 200), (None, 200)])
def test_n3_cross_site_event_polls_refused(client, site, code):
    headers = {"Sec-Fetch-Site": site, "Sec-Fetch-Mode": "no-cors"} if site else {}
    r = client.get(
        "/v1/events",
        params={"role": "inserter", "instance": "00000000-0000-4000-8000-000000000000", "timeout": 0},
        headers=headers,
    )
    assert r.status_code == code
    if code == 403:
        assert c_status_inserter(client) is None


def c_status_inserter(client):
    return client.get("/v1/status").json()["inserter"]


def test_n4_second_service_on_same_state_dir_refuses(home):
    with make_client(home) as c:
        app2 = create_app(config_for(home))
        with pytest.raises(AlreadyRunning), TestClient(app2, base_url=BASE):
            pass
        assert c.get("/v1/health").status_code == 200
    with make_client(home) as c:  # released at shutdown
        assert c.get("/v1/health").status_code == 200


def test_n6_ready_carries_warnings(client):
    assert client.get("/v1/ready").json()["warnings"] == ["STUB_PIPELINE", "ALERTS_NOT_IMPLEMENTED"]
