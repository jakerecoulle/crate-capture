"""F14 assurance C1/C2: a parked observer poll wakes as soon as the lease is free.

C1: after ``/lease/release`` the observer device took over 46 s later (its 25 s observer poll did not wake);
after a crash, 60 s. Now an observer-role poll returns at once when the lease is free (release, TTL expiry,
nobody holds it) with ``lease_free: true``, and a parked poll wakes just after the holder's TTL runs out
instead of at its next renew tick. C2: every poll response carries ``ttl_s``. Real time throughout.
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import threading
import time
import uuid

import pytest
from test_f6_chaos import service
from test_f6b_lease import _POLLER
from unit.api.helpers import Device, config_for, make_client


def _client(home, ttl=2.0, renew=1.0):
    """TTL 2 s, renew 1 s: old renew-tick wake: TTL + up to 1 s; the new wake: TTL + 0.05 s."""
    return make_client(home, cfg=config_for(home, lease_timeout_s=ttl, lease_renew_s=renew))


def _bg(d: Device, timeout: float, out: list) -> threading.Thread:
    def run():
        t0 = time.monotonic()
        body = d.poll(timeout=timeout)
        out.append((body, time.monotonic() - t0, time.monotonic()))

    th = threading.Thread(target=run)
    th.start()
    return th


def test_poll_response_carries_ttl_s_and_lease_free(home):
    with _client(home, ttl=4.0, renew=1.0) as c:
        a, b = Device(c), Device(c, role="observer")
        ra = a.poll()
        assert ra["lease"] == "inserter" and ra["ttl_s"] == 4.0 and ra["lease_free"] is False
        rb = b.poll()
        assert rb["lease"] == "observer" and rb["ttl_s"] == 4.0 and rb["lease_free"] is False


def test_observer_poll_returns_at_once_when_nobody_holds_the_lease(home):
    with _client(home) as c:
        b = Device(c, role="observer")
        t0 = time.monotonic()
        body = b.poll(timeout=10)
        assert time.monotonic() - t0 < 0.5
        assert body["lease"] == "observer" and body["lease_free"] is True


def test_observer_poll_stays_parked_while_the_holder_renews(home):
    """No busy loop: with a live holder (parked, renewing) the observer poll runs its full timeout."""
    with _client(home) as c:
        a, b = Device(c), Device(c, role="observer")
        a.poll()
        out_a: list = []
        th_a = _bg(a, 3.0, out_a)  # renews every 1 s, past the 2 s TTL
        time.sleep(0.1)
        body = b.poll(timeout=2.5)
        th_a.join(5)
        assert body["lease"] == "observer" and body["lease_free"] is False


def test_release_wakes_a_parked_observer_poll_under_1s(home):
    """C1 clean path: holder releases, the observer's same parked poll returns in < 1 s; its next
    inserter poll takes the lease."""
    with make_client(home) as c:  # default TTL 30 s, renew 5 s: nothing but the release can wake it
        a, b_obs = Device(c), Device(c, role="observer")
        assert a.poll()["lease"] == "inserter"
        out: list = []
        th = _bg(b_obs, 25.0, out)
        time.sleep(0.3)
        assert th.is_alive(), "parked while the holder is live"
        t_rel = time.monotonic()
        assert c.post("/v1/lease/release", json={"instance": a.instance}).json()["released"] is True
        th.join(5)
        body, _, t_ret = out[0]
        took = t_ret - t_rel
        assert body["lease_free"] is True and body["ttl_s"] == 30.0
        assert took < 1.0, took
        b_ins = Device(c, instance=b_obs.instance)
        assert b_ins.poll()["lease"] == "inserter"
        print(f"observer woke {took * 1000:.0f} ms after release")


def test_silent_holder_wakes_a_parked_observer_just_after_ttl(home):
    """C1 crash path, in process: the holder stops polling; the parked observer returns within TTL + 0.3 s
    of the holder's last renew (the old renew-tick wake was TTL + up to renew_s)."""
    with _client(home, ttl=2.0, renew=1.0) as c:
        a, b = Device(c), Device(c, role="observer")
        a.poll()
        t_last = time.monotonic()
        time.sleep(0.4)  # off the renew grid on purpose
        out: list = []
        th = _bg(b, 10.0, out)
        th.join(6)
        body, _, t_ret = out[0]
        took = t_ret - t_last
        assert body["lease_free"] is True
        assert 2.0 <= took < 2.3, took
        print(f"observer woke {took:.2f} s after the holder's last renew (ttl 2.0)")


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX signals")
@pytest.mark.parametrize("role", ["observer", "inserter"])
def test_crashed_holder_parked_contender_takes_over_within_ttl_plus_2s(tmp_path, role):
    """Real uvicorn: the holder's poller is SIGKILLed mid long-poll. The dead poll does not renew once
    more (disconnect checked before the query), so the contender takes over within TTL + 2 s of the kill
    (measured: TTL + ~0.1 s)."""
    ttl, renew = 3.0, 1.5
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
            time.sleep(renew * 1.3)  # mid renew cycle
            os.kill(p.pid, signal.SIGKILL)
            p.wait()
            t_kill = time.monotonic()
            r = svc.get("/v1/events", params={"role": role, "instance": b, "timeout": 10}).json()
            if role == "observer":
                assert r["lease_free"] is True
                r = svc.poll(b)
            took = time.monotonic() - t_kill
        finally:
            if p.poll() is None:
                p.kill()
        assert r["lease"] == "inserter"
        assert took < ttl + 2.0, took
        assert took < ttl + 0.5, f"{took:.2f} s: the dead poll renewed after the kill"
        print(f"{role}: takeover {took:.2f} s after SIGKILL (ttl {ttl})")
