"""F13 with the real app (TestClient + SQLite + stub pipeline) and a fake runner:
N07, N17, N18, N20, N24, N25, N50, N52-N55, N72.
The stub pipeline finalises every capture red (``ANALYZER_UNAVAILABLE``)."""

from __future__ import annotations

import threading
import time

import pytest

from crate_capture import alerts, contracts
from unit.api.helpers import Device, make_client, post_ok, wait_state


class Runner:
    def __init__(self, rc: int = 0, delay: float = 0.0):
        self.rc, self.delay = rc, delay
        self.calls: list[list[str]] = []

    def __call__(self, argv, timeout):
        if self.delay:
            time.sleep(self.delay)
        self.calls.append(argv)
        return self.rc, ""


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    for v in ("CRATE_CAPTURE_HOME", "CRATE_CAPTURE_LIBRARY", "CRATE_FAULT", "CRATE_CAPTURE_PORT"):
        monkeypatch.delenv(v, raising=False)
    return tmp_path


@pytest.fixture
def mac(monkeypatch):
    """The channel as on macOS, with a fake runner (no real osascript)."""
    run = Runner()
    monkeypatch.setattr(alerts, "IMPLEMENTED", True)
    alerts.reset(runner=run, platform="darwin", which=lambda _n: None)
    return run


def _wait_calls(run: Runner, n: int, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while len(run.calls) < n and time.monotonic() < deadline:
        time.sleep(0.01)


def _alert_errors(c) -> list[dict]:
    return [e for e in c.get("/v1/status").json()["last_errors"] if e["code"] == "ALERT_FAILED"]


def test_n50_n51_one_notification_per_red_capture_and_status_ok(home, mac):
    with make_client(home) as c:
        cid, _, _ = post_ok(c)
        wait_state(c, cid, "delivering")
        _wait_calls(mac, 1)
        assert len(mac.calls) == 1 and "RED" in mac.calls[0][4]
        st = c.get("/v1/status").json()
        contracts.validate("status", st)
        assert st["alerts"] == {"ok": True, "last_failure_at": None}
        assert _alert_errors(c) == []
        assert "ALERTS_NOT_IMPLEMENTED" not in st["warnings"]  # N72


def test_n52_n53_n55_ack_paths(home, mac):
    with make_client(home) as c:
        a, _, _ = post_ok(c, seed=1)
        b, _, _ = post_ok(c, seed=2)
        wait_state(c, a, "delivering")
        wait_state(c, b, "delivering")
        _wait_calls(mac, 2)
        assert len(mac.calls) == 2  # two reds: never coalesced
        d = Device(c)
        evs = {e["capture_id"]: e["seq"] for e in d.poll()["events"]}
        assert d.ack(evs[a], "inboxed").status_code == 200  # N53: no second alert
        assert len(mac.calls) == 2
        r = d.ack(evs[b], "failed", error={"code": "CLIP_CREATE_FAILED", "message": "m"})
        assert r.status_code == 200
        assert len(mac.calls) == 3  # N52: INSERT_FAILED is announced, red, at once
        assert "RED" in mac.calls[2][4]
        assert c.post(f"/v1/captures/{b}/redeliver").status_code == 202
        time.sleep(0.1)
        assert len(mac.calls) == 3  # N55: redeliver does not alert again


def test_n17_n18_n24_failure_visible_in_status_and_recovers(home, mac):
    mac.rc = 1
    with make_client(home) as c:
        cid, _, _ = post_ok(c)
        wait_state(c, cid, "delivering")
        _wait_calls(mac, 1)
        for _ in range(100):
            if _alert_errors(c):
                break
            time.sleep(0.01)
        errs = _alert_errors(c)
        assert len(errs) == 1 and errs[0]["capture_id"] == cid  # N21: recorded once (by F6)
        st = c.get("/v1/status").json()
        contracts.validate("status", st)
        assert st["alerts"]["ok"] is False and st["alerts"]["last_failure_at"]
        # N18: 11 later errors push ALERT_FAILED out of last_errors; /status.alerts still shows it
        ctx = c.app.state.ctx
        for i in range(11):
            ctx.record_error(f"OTHER_{i}", "x")
        st = c.get("/v1/status").json()
        assert not [e for e in st["last_errors"] if e["code"] == "ALERT_FAILED"]
        assert st["alerts"]["ok"] is False
        # N24: a later success clears the flag
        mac.rc = 0
        cid2, _, _ = post_ok(c, seed=3)
        wait_state(c, cid2, "delivering")
        _wait_calls(mac, 2)
        for _ in range(100):
            if c.get("/v1/status").json()["alerts"]["ok"]:
                break
            time.sleep(0.01)
        assert c.get("/v1/status").json()["alerts"]["ok"] is True


def test_n20_failure_never_changes_level_or_blocks_delivery(home, mac):
    mac.rc = 1
    with make_client(home) as c:
        cid, _, _ = post_ok(c)
        body = wait_state(c, cid, "delivering")
        assert body["level"] == "red"
        assert "ALERT_FAILED" not in body["result"]["system"]["reasons"]
        d = Device(c)
        assert [e["capture_id"] for e in d.poll()["events"]] == [cid]


def test_n25_x02_slow_runner_does_not_stall_ack_or_health(home, mac):
    mac.delay = 0.5
    with make_client(home) as c:
        cid, _, _ = post_ok(c)
        wait_state(c, cid, "delivering")
        _wait_calls(mac, 1)
        d = Device(c)
        [ev] = d.poll()["events"]
        res = {}

        def ack():
            t0 = time.monotonic()
            res["r"] = d.ack(ev["seq"], "failed", error={"code": "WARP_FAILED", "message": "m"})
            res["dt"] = time.monotonic() - t0

        t = threading.Thread(target=ack)
        t.start()
        t.join(10)
        assert res["r"].status_code == 200 and res["dt"] < alerts.TIMEOUT_S + 1


def test_n07_n75_lifespan_exit_flushes_pending_summary(home, mac):
    with make_client(home) as c:
        ctx = c.app.state.ctx
        for i in range(3):
            ctx.raise_alert(capture_id=f"y{i}", level="yellow", reasons=["AUDIO_SHORT"], title=f"T{i}")
        assert len(mac.calls) == 1 and alerts.notifier().pending_count() == 2
    # lifespan exit called alerts.shutdown() before closing the store
    assert len(mac.calls) == 2 and mac.calls[1][5] == "2 captures need review"
    assert alerts.notifier().pending_count() == 0


def test_n15_linux_status_is_honest(home):
    # the suite default (tests/conftest.py) is the CI platform: linux
    with make_client(home) as c:
        st = c.get("/v1/status").json()
        assert st["alerts"]["ok"] is False
        assert "ALERTS_NOT_IMPLEMENTED" in st["warnings"]


def test_n08_failed_summary_reaches_last_errors_coalesced(home, mac):
    with make_client(home) as c:
        ctx = c.app.state.ctx
        ctx.raise_alert(capture_id="y0", level="yellow", reasons=["AUDIO_SHORT"], title="T0")
        mac.rc = 1
        for i in range(1, 4):
            ctx.raise_alert(capture_id=f"y{i}", level="yellow", reasons=["AUDIO_SHORT"], title=f"T{i}")
        assert alerts.notifier().pending_count() == 3 and _alert_errors(c) == []
        alerts.shutdown()  # flush the pending summary now; it fails
        errs = _alert_errors(c)
        assert len(errs) == 1 and errs[0]["count"] == 3  # one coalesced row covering the 3 captures
        assert c.get("/v1/status").json()["alerts"]["ok"] is False
