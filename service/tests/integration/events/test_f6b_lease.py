"""F6b: lease release on clean shutdown + 20 s TTL renewed by parked polls (wave-3 ruling A1).

F8 assurance major: after a Node restart inserts paused ~100 s (old instance held the lease for 60 s).
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import textwrap
import threading
import time
import uuid

import pytest
from test_f6_chaos import service
from unit.api.helpers import Device, config_for, make_client, post_ok, wait_state

from crate_capture import contracts
from crate_capture.config import ConfigError, load_config


def _release(c, instance):
    return c.post("/v1/lease/release", json={"instance": instance})


def _holder(c):
    s = c.get("/v1/status").json()
    contracts.validate("status", s)
    return s["inserter"]


@pytest.fixture
def c(home, clock):
    with make_client(home, clock=clock) as client:
        yield client


# --- release (fake clock) ---------------------------------------------------------------------------------


def test_release_by_holder_frees_lease_next_poll_takes_it(c, clock):
    a, b = Device(c), Device(c)
    a.poll()
    assert b.poll()["lease"] == "observer"
    r = _release(c, a.instance)
    assert r.status_code == 200 and r.json() == {"released": True, "instance": a.instance}
    assert _holder(c) is None
    assert b.poll()["lease"] == "inserter"  # no TTL wait: same instant
    assert a.ack(1).json()["error"]["code"] in ("NOT_LEASE_HOLDER", "NOT_FOUND")


def test_release_by_non_holder_is_noop(c):
    a, b = Device(c), Device(c)
    assert _release(c, a.instance).json() == {"released": False, "instance": a.instance}  # nobody holds it
    a.poll()
    b.poll()
    r = _release(c, b.instance)
    assert r.status_code == 200 and r.json()["released"] is False
    assert _holder(c)["instance"] == a.instance
    assert b.poll()["lease"] == "observer"
    assert _release(c, a.instance).json()["released"] is True
    assert _release(c, a.instance).json()["released"] is False  # twice: second is a no-op


@pytest.mark.parametrize("body", [b"", b"not json", b"[]", b'{"instance": 5}', b'{"instance": "ABC"}', b"{}"])
def test_release_bad_body_400(c, body):
    r = c.post("/v1/lease/release", content=body, headers={"content-type": "application/json"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "BAD_REQUEST", r.text
    contracts.validate("error", r.json())


def test_ttl_is_20s_and_status_reports_it(c, clock):
    a, b = Device(c), Device(c)
    a.poll()
    assert _holder(c)["ttl_s"] == 20.0
    clock.advance(19.9)
    assert b.poll()["lease"] == "observer"
    clock.advance(0.2)
    assert b.poll()["lease"] == "inserter"


def test_unacked_insert_moves_to_new_holder_after_release(c):
    cid = post_ok(c)[0]
    wait_state(c, cid, "delivering")
    a, b = Device(c), Device(c)
    ev = a.poll()["events"][0]
    _release(c, a.instance)  # shutdown before the ack
    got = b.poll()
    assert got["lease"] == "inserter" and [e["seq"] for e in got["events"]] == [ev["seq"]]
    assert b.ack(ev["seq"]).status_code == 200
    assert a.ack(ev["seq"], "failed").json()["error"]["code"] == "ACK_CONFLICT"  # first ack won


def test_config_rejects_renew_too_close_to_ttl(tmp_path):
    state = tmp_path / "s"
    state.mkdir()
    (state / "config.toml").write_text("lease_timeout_s = 8\nlease_renew_s = 5\n")
    with pytest.raises(ConfigError, match="lease_renew_s"):
        load_config({"HOME": str(tmp_path), "CRATE_CAPTURE_HOME": str(state)})
    (state / "config.toml").write_text("lease_timeout_s = 10\nlease_renew_s = 5\n")
    cfg = load_config({"HOME": str(tmp_path), "CRATE_CAPTURE_HOME": str(state)})
    assert (cfg.lease_timeout_s, cfg.lease_renew_s) == (10.0, 5.0)
    d = load_config({"HOME": str(tmp_path)})
    assert (d.lease_timeout_s, d.lease_renew_s, d.poll_default_timeout_s) == (20.0, 5.0, 25.0)


# --- real time: parked polls ------------------------------------------------------------------------------


def _fast(home):
    """TTL 1 s, renew 0.25 s: the 20 s / 5 s ratios, 20x faster."""
    return make_client(home, cfg=config_for(home, lease_timeout_s=1.0, lease_renew_s=0.25))


def _bg_poll(d, timeout, out):
    t0 = time.monotonic()
    out.append((d.poll(timeout=timeout), time.monotonic() - t0))


def test_release_then_takeover_within_one_poll(home):
    """B is parked (role=inserter, got observer). A releases: B's *same* poll returns as inserter with the
    pending insert, without waiting for TTL or B's next poll."""
    with make_client(home) as c:  # default TTL 20 s, renew 5 s: takeover must not wait for either
        cid = post_ok(c)[0]
        wait_state(c, cid, "delivering")
        a, b = Device(c), Device(c)
        seq = a.poll()["events"][0]["seq"]
        out: list = []
        th = threading.Thread(target=_bg_poll, args=(b, 10, out))
        th.start()
        time.sleep(0.3)
        assert th.is_alive()  # parked as observer
        t_rel = time.monotonic()
        assert _release(c, a.instance).json()["released"] is True
        th.join(5)
        body, _ = out[0]
        took = time.monotonic() - t_rel
        assert body["lease"] == "inserter" and [e["seq"] for e in body["events"]] == [seq]
        assert took < 1.0, took
        assert b.ack(seq).status_code == 200


def test_parked_holder_keeps_lease_past_ttl(home):
    """A poll longer than the TTL (F8: 25 s vs 20 s) renews while parked: a contender never takes over."""
    with _fast(home) as c:
        a, b = Device(c), Device(c)
        a.poll()
        out: list = []
        th = threading.Thread(target=_bg_poll, args=(a, 3.0, out))  # 3x TTL
        th.start()
        leases = []
        while th.is_alive():
            leases.append(b.poll()["lease"])
            time.sleep(0.1)
        th.join()
        assert out[0][0]["lease"] == "inserter" and out[0][1] >= 2.9
        assert len(leases) > 10 and set(leases) == {"observer"}, leases


def test_released_holder_parked_poll_returns_and_does_not_retake(home):
    """Shutdown order bug guard: the dying instance's parked poll must not grab the lease back."""
    with _fast(home) as c:
        a, b = Device(c), Device(c)
        a.poll()
        out: list = []
        th = threading.Thread(target=_bg_poll, args=(a, 5.0, out))
        th.start()
        time.sleep(0.2)
        assert _release(c, a.instance).json()["released"] is True
        th.join(2)
        body, took = out[0]
        assert body["lease"] == "observer" and took < 1.0, (body, took)
        assert _holder(c) is None
        assert b.poll()["lease"] == "inserter"


def test_parked_contender_takes_expired_lease_mid_poll(home):
    """Holder goes silent (no release): a parked inserter-poller takes over within TTL + renew + margin."""
    with _fast(home) as c:
        a, b = Device(c), Device(c)
        a.poll()
        t_last = time.monotonic()
        out: list = []
        th = threading.Thread(target=_bg_poll, args=(b, 10.0, out))
        th.start()
        th.join(5)
        body, _ = out[0]
        took = time.monotonic() - t_last
        assert body["lease"] == "inserter"
        assert 1.0 <= took < 1.0 + 0.25 + 0.5, took


def test_two_devices_race_with_release_and_restart_exactly_20_inserts(home):
    """2 devices, 20 captures, short TTL; the holder 'restarts' (release + new instance id) mid-stream."""
    with _fast(home) as c:
        ids = [post_ok(c, seed=i)[0] for i in range(20)]
        for cid in ids:
            wait_state(c, cid, "delivering")
        devs = [Device(c), Device(c)]
        inserted: list[str] = []
        lock = threading.Lock()
        stop = threading.Event()

        def run(k):
            n = 0
            while not stop.is_set():
                d = devs[k]
                b = d.poll(timeout=0.2)
                for e in b["events"]:
                    if e["type"] != "capture.insert":
                        continue
                    assert b["lease"] == "inserter", "an observer received an insert"
                    if d.ack(e["seq"]).status_code == 200:
                        with lock:
                            inserted.append(e["capture_id"])
                    n += 1
                    if n % 4 == 0:  # Node restart: release, come back as a new instance
                        _release(c, d.instance)
                        devs[k] = Device(c)
                    break

        ths = [threading.Thread(target=run, args=(k,)) for k in (0, 1)]
        for t in ths:
            t.start()
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and len(inserted) < 20:
            time.sleep(0.05)
        time.sleep(0.5)
        stop.set()
        for t in ths:
            t.join()
        assert sorted(inserted) == sorted(ids), (len(inserted), len(set(inserted)))
        assert c.get("/v1/status").json()["counts"] == {"inserted": 20}


# --- chaos: a holder process SIGKILLed mid-poll, no release -----------------------------------------------

_POLLER = textwrap.dedent(
    """
    import sys, httpx
    base, inst = sys.argv[1], sys.argv[2]
    while True:
        q = {"role": "inserter", "instance": inst, "timeout": 25}
        httpx.get(base + "/v1/events", params=q, timeout=40)
    """
)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX signals")
@pytest.mark.parametrize("ttl,renew", [(2.0, 0.5)])
def test_crashed_holder_no_release_recovered_within_ttl(tmp_path, ttl, renew):
    """Real uvicorn: the holder's Node dies mid long-poll (socket closed, no release). The server stops
    renewing for the dead poll and a parked contender takes the lease within TTL + renew + margin."""
    state = tmp_path / "Library/Application Support/crate-capture"
    state.mkdir(parents=True)
    (state / "config.toml").write_text(f"lease_timeout_s = {ttl}\nlease_renew_s = {renew}\n")
    with service(tmp_path) as svc:
        svc.start()
        a, b = str(uuid.uuid4()), str(uuid.uuid4())
        p = subprocess.Popen([sys.executable, "-c", _POLLER, svc.base, a])
        try:
            deadline = time.monotonic() + 10
            while (svc.get("/v1/status").json()["inserter"] or {}).get("instance") != a:
                assert time.monotonic() < deadline
                time.sleep(0.05)
            time.sleep(ttl * 1.5)  # parked past the TTL: still the holder
            assert svc.poll(b)["lease"] == "observer"
            os.kill(p.pid, signal.SIGKILL)
            p.wait()
            t_kill = time.monotonic()
            body = svc.poll(b, timeout=8)
            took = time.monotonic() - t_kill
        finally:
            if p.poll() is None:
                p.kill()
        assert body["lease"] == "inserter"
        assert took < renew + ttl + renew + 1.0, took
        print(f"takeover after SIGKILL: {took:.2f} s (ttl {ttl}, renew {renew})")
