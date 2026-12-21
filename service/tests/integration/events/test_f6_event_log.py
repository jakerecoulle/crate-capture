"""Event log, long-poll, cursor, lease, stale/offline, acks (test plan E01-E29, H02, H03)."""

from __future__ import annotations

import contextlib
import json
import statistics
import threading
import time
import uuid
from unittest import mock

import pytest
from unit.api.helpers import Device, make_client, post_ok, wait_state

from crate_capture import contracts, events


def _err(r, status, code):
    assert r.status_code == status, r.text
    contracts.validate("error", r.json())
    assert r.json()["error"]["code"] == code, r.json()


def _captures(c, n, **kw):
    ids = [post_ok(c, seed=i, **kw)[0] for i in range(n)]
    for cid in ids:
        wait_state(c, cid, "delivering")
    return ids


def _review_changed(c, cid="0193f2a4-6b1c-7d3e-9f00-4a5b6c7d8e9f"):
    ctx = c.app.state.ctx
    with ctx.store.tx() as conn:
        seq = events.append_review_changed(conn, cid, ctx.now())
    ctx.hub.notify()
    return seq


def _cursor(c):
    ctx = c.app.state.ctx
    with ctx.store.read() as conn:
        return conn.execute("SELECT seq FROM cursors").fetchone()[0]


@pytest.fixture
def c(home, clock):
    with make_client(home, clock=clock) as client:
        yield client


# --- delivery --------------------------------------------------------------------------------------------


def test_e01_one_insert_per_capture_valid(c):
    [cid] = _captures(c, 1)
    [ev] = Device(c).poll()["events"]
    contracts.validate("event", ev)
    contracts.validate("result", c.get(f"/v1/captures/{cid}").json()["result"])
    assert ev["type"] == "capture.insert" and ev["capture_id"] == cid


def test_e02_batches_of_20_in_order(c):
    _captures(c, 25)
    d = Device(c)
    b1 = d.poll()
    assert len(b1["events"]) == 20
    seqs = [e["seq"] for e in b1["events"]]
    assert seqs == sorted(seqs)
    for e in b1["events"]:
        d.ack(e["seq"])
    b2 = d.poll(after=b1["cursor"])
    assert len(b2["events"]) == 5 and b2["events"][0]["seq"] > seqs[-1]


@pytest.mark.parametrize("timeout,expect_s", [(0, 0), (1, 1)])
def test_e03_empty_poll_returns_at_timeout(c, timeout, expect_s):
    t = time.monotonic()
    body = Device(c).poll(timeout=timeout)
    took = time.monotonic() - t
    assert body["events"] == [] and body["lease"] == "inserter"
    assert expect_s <= took < expect_s + 0.5


def test_e03_timeout_validation_and_clamp(c, monkeypatch):
    inst = str(uuid.uuid4())
    for bad in ("-1", "abc", "nan"):
        _err(
            c.get("/v1/events", params={"role": "inserter", "instance": inst, "timeout": bad}),
            400,
            "BAD_REQUEST",
        )
    object.__setattr__(c.app.state.ctx.cfg, "poll_max_timeout_s", 0.3)
    t = time.monotonic()
    c.get("/v1/events", params={"role": "inserter", "instance": inst, "timeout": 300})
    assert time.monotonic() - t < 1.0


def _parked_poll(c, role, out, instance=None):
    d = Device(c, instance=instance, role=role)
    t0 = time.monotonic()
    body = d.poll(timeout=5)
    out.append((time.monotonic() - t0, body, time.monotonic()))


@contextlib.contextmanager
def _park_signal(n: int = 1):
    """Set a flag when a long-poll takes the hub event (just before it parks), so the test appends
    only after the poll is really waiting. A fixed sleep raced on slow CI runners: the append landed
    before the poll started, the poll began at the new head and timed out empty (flake 2026-12-21)."""
    parked = threading.Event()
    seen = [0]
    lock = threading.Lock()
    real = events.EventHub.current

    def current(self):
        ev = real(self)
        with lock:
            seen[0] += 1
            if seen[0] >= n:
                parked.set()
        return ev

    with mock.patch.object(events.EventHub, "current", current):
        yield parked


def _hold_lease(c) -> None:
    """F14 C1: an observer poll returns at once while the lease is free; park it behind a live holder
    (the fake clock never lets the holder's TTL run out)."""
    Device(c).poll()


def _wake_latencies(c, role) -> list[float]:
    if role == "observer":
        _hold_lease(c)
    lat = []
    for _ in range(20):
        out: list = []
        with _park_signal() as parked:
            th = threading.Thread(target=_parked_poll, args=(c, role, out))
            th.start()
            assert parked.wait(5), "poll never parked"
            time.sleep(0.02)
        t_append = time.monotonic()
        seq = _review_changed(c)
        th.join()
        _, body, t_back = out[0]
        assert [e["seq"] for e in body["events"]][-1] == seq
        lat.append(t_back - t_append)
    print(f"wake latency {role}: max {max(lat) * 1000:.1f} ms, median {statistics.median(lat) * 1000:.1f} ms")
    return lat


@pytest.mark.mac
@pytest.mark.parametrize("role", ["inserter", "observer"])
def test_e04_wake_under_100ms(c, role):
    """The spec bound (< 100 ms), on the Mac. Shared CI runners stall threads for 100+ ms (main 754029a)."""
    lat = _wake_latencies(c, role)
    assert max(lat) < 0.1, lat


@pytest.mark.parametrize("role", ["inserter", "observer"])
def test_e04_wake_well_before_timeout(c, role):
    """CI-safe: a parked poll is woken by the append (< 1 s), never left to its 5 s timeout."""
    lat = _wake_latencies(c, role)
    # Well before the 5 s timeout; shared CI runners stall threads by 1 s+ (flake 2026-12-21).
    assert max(lat) < 3.0, lat
    assert statistics.median(lat) < 0.5, lat


def test_e04_ten_parked_waiters_all_wake(c):
    _hold_lease(c)
    out: list = []
    ths = [threading.Thread(target=_parked_poll, args=(c, "observer", out)) for _ in range(10)]
    with _park_signal(10) as parked:
        [t.start() for t in ths]
        assert parked.wait(10), "not all polls parked"
        time.sleep(0.02)
    t_append = time.monotonic()
    seq = _review_changed(c)
    [t.join() for t in ths]
    # Woken by the append, never left to the 5 s poll timeout. Measured from the append (not from thread
    # start), with CI-runner headroom: shared runners stall threads by 1 s+ (F6 e04 flake, 2026-12-21).
    assert len(out) == 10
    assert all(o[1]["events"][0]["seq"] == seq for o in out)
    assert max(o[2] - t_append for o in out) < 3.0, [round(o[2] - t_append, 3) for o in out]


def test_e05_append_between_query_and_park_is_not_missed(c, monkeypatch):
    _hold_lease(c)
    real = events.fetch
    fired = threading.Event()

    def fetch(conn, cfg, lease, after, now):
        b = real(conn, cfg, lease, after, now)
        if not b.events and not fired.is_set():
            fired.set()
            threading.Thread(target=lambda: _review_changed(c)).start()
            time.sleep(0.05)  # the append commits after this query but before the wait
        return b

    monkeypatch.setattr(events, "fetch", fetch)
    out: list = []
    _parked_poll(c, "observer", out)
    assert out[0][1]["events"] and out[0][0] < 1.0


# --- cursor ----------------------------------------------------------------------------------------------


def test_e06_t16_fresh_device_after_acks_gets_nothing(c):
    _captures(c, 3)
    d = Device(c)
    for e in d.poll()["events"]:
        assert d.ack(e["seq"]).status_code == 200
    fresh = Device(c)
    assert fresh.poll(after=0)["events"] == []
    assert d.poll(after=0)["events"] == []


def test_e07_e08_out_of_order_acks(c):
    _captures(c, 3)
    d = Device(c)
    s1, s2, s3 = (e["seq"] for e in d.poll()["events"])
    d.ack(s1)
    d.ack(s3)
    assert _cursor(c) == s1
    # E08: the unacked insert comes back even with an `after` hint past it
    assert [e["seq"] for e in d.poll(after=s3)["events"]] == [s2]
    d.ack(s2)
    assert _cursor(c) == s3


def test_e09_review_changed_never_blocks_and_never_replays(c):
    [cid] = _captures(c, 1)
    d = Device(c)
    [ins] = d.poll()["events"]
    rc = _review_changed(c, cid)
    b = d.poll(after=ins["seq"])
    assert [e["seq"] for e in b["events"]] == [ins["seq"], rc]  # the unacked insert, then the review
    d.ack(ins["seq"])
    assert _cursor(c) == rc  # A4: the cursor moves past the delivered review.changed
    assert d.poll(after=0)["events"] == []
    # a review.changed delivered with nothing pending is passed over too
    rc2 = _review_changed(c, cid)
    assert [e["seq"] for e in d.poll(after=rc)["events"]] == [rc2]
    assert _cursor(c) == rc2
    assert Device(c).poll(after=0)["events"] == []


def test_e10_observer_gets_only_review_changed(c):
    [cid] = _captures(c, 1)
    holder = Device(c)
    holder.poll()
    obs = Device(c, role="observer")
    assert obs.poll()["lease"] == "observer"
    rc = _review_changed(c, cid)
    b = obs.poll(after=0)
    assert b["events"] == []  # D4: an observer with no position starts from now
    b = obs.poll(after=rc - 1)
    assert [e["type"] for e in b["events"]] == ["review.changed"]
    _err(obs.ack(rc), 404, "NOT_FOUND")


# --- stale / offline -------------------------------------------------------------------------------------


def test_e11_created_offline_boundaries(c, clock):
    d = Device(c)
    d.poll()
    clock.advance(59)
    a = _captures(c, 1)[0]
    d.poll()
    clock.advance(60)
    b = post_ok(c, seed=10)[0]
    wait_state(c, b, "delivering")
    d.poll()
    clock.advance(60.001)
    x = post_ok(c, seed=11)[0]
    wait_state(c, x, "delivering")
    evs = {e["capture_id"]: e for e in Device(c).poll()["events"]}
    assert evs[a]["created_offline"] is False
    assert evs[b]["created_offline"] is False  # exactly 60 s: still online
    assert evs[x]["created_offline"] is True and evs[x]["stale"] is True


def test_e12_stale_age_boundaries(c, clock):
    d = Device(c)
    d.poll()
    [cid] = _captures(c, 1)
    clock.advance(7199)
    d.poll()
    assert d.poll()["events"][0]["stale"] is False
    clock.advance(2)
    [ev] = d.poll()["events"]
    assert ev["stale"] is True and ev["created_offline"] is False


def test_e12_stale_after_config(home, clock):
    from unit.api.helpers import config_for

    with make_client(home, clock=clock, cfg=config_for(home, stale_after_s=10.0)) as c:
        d = Device(c)
        d.poll()
        _captures(c, 1)
        clock.advance(11)
        assert d.poll()["events"][0]["stale"] is True


def test_e13_e14_first_start_offline_then_inboxed(c):
    [cid] = _captures(c, 1)  # no device has ever polled
    d = Device(c)
    [ev] = d.poll()["events"]
    assert ev["created_offline"] is True and ev["stale"] is True
    assert d.ack(ev["seq"], "inboxed").status_code == 200
    assert [
        x["capture_id"] for x in c.get("/v1/captures", params={"state": "inboxed"}).json()["captures"]
    ] == [cid]
    assert c.get("/v1/status").json()["needs_review"]["red"] == 1
    errs = [e["code"] for e in c.get("/v1/status").json()["last_errors"]]
    assert "ALERT_FAILED" in errs  # the alert attempt still happened (stub: recorded as not delivered)


def test_offline_survives_restart(home, clock):
    inst = str(uuid.uuid4())
    with make_client(home, clock=clock) as c:
        Device(c, instance=inst).poll()
    clock.advance(30)
    with make_client(home, clock=clock) as c:
        cid = post_ok(c)[0]
        wait_state(c, cid, "delivering")
        [ev] = Device(c, instance=inst).poll()["events"]
        assert ev["created_offline"] is False


# --- lease -----------------------------------------------------------------------------------------------


def test_e15_sticky_lease_second_inserter_is_observer_and_409(c, clock):
    _captures(c, 1)
    a, b = Device(c), Device(c)
    [ev] = a.poll()["events"]
    clock.advance(1)
    rb = b.poll()
    assert rb["lease"] == "observer" and rb["events"] == []  # the holder keeps it
    assert a.poll()["lease"] == "inserter"
    _err(b.ack(ev["seq"]), 409, "NOT_LEASE_HOLDER")
    assert a.ack(ev["seq"]).status_code == 200
    assert c.get("/v1/status").json()["inserter"]["instance"] == a.instance


def test_e16_lease_expiry(c, clock):
    a, b = Device(c), Device(c)
    a.poll()
    clock.advance(1)
    assert b.poll()["lease"] == "observer"
    clock.advance(28.5)  # holder silent 29.5 s: keeps it (F6b TTL 30 s)
    assert b.poll()["lease"] == "observer"
    clock.advance(1)  # holder silent 30.5 s: lost
    assert b.poll()["lease"] == "inserter"
    assert a.poll()["lease"] == "observer"
    assert c.get("/v1/status").json()["inserter"]["instance"] == b.instance
    clock.advance(31)
    assert c.get("/v1/status").json()["inserter"] is None


def test_two_live_devices_race_20_captures_exactly_20_inserts(home):
    """F8 bench 8b: two Live instances (two separate sets, no shared dedupe) polling as inserter at once."""
    with make_client(home) as c:
        ids = _captures(c, 20)
        devs = [Device(c), Device(c)]
        tracks: dict[str, list[str]] = {d.instance: [] for d in devs}  # each Live set's own tracks
        stop = threading.Event()

        def run(d):
            while not stop.is_set():
                b = d.poll(timeout=0.2)
                for e in b["events"]:
                    if e["type"] != "capture.insert":
                        continue
                    if b["lease"] != "inserter":
                        raise AssertionError("an observer received an insert")
                    tracks[d.instance].append(e["capture_id"])  # inserted into this set
                    r = d.ack(e["seq"], "inserted")
                    assert r.status_code == 200, r.text

        ths = [threading.Thread(target=run, args=(d,)) for d in devs]
        [t.start() for t in ths]
        deadline = time.monotonic() + 20
        while c.get("/v1/status").json()["counts"].get("inserted", 0) < 20 and time.monotonic() < deadline:
            time.sleep(0.05)
        stop.set()
        [t.join() for t in ths]
        all_tracks = [x for v in tracks.values() for x in v]
        assert len(all_tracks) == 20 and sorted(all_tracks) == sorted(ids)
        assert sum(1 for v in tracks.values() if v) == 1  # one set got every insert
        assert c.get("/v1/status").json()["counts"] == {"inserted": 20}


def test_e17_flapping_never_loses_or_duplicates(c, clock):
    _captures(c, 6)
    devs = [Device(c), Device(c)]
    acked: dict[int, str] = {}
    for i in range(50):
        d = devs[i % 2]
        clock.advance(61 if i % 5 == 0 else 1)  # a holder silent > TTL loses the lease
        b = d.poll()
        for e in b["events"]:
            if e["type"] == "capture.insert":
                r = d.ack(e["seq"], "duplicate" if e["seq"] in acked else "inserted")
                if r.status_code == 200:
                    acked.setdefault(e["seq"], d.instance)
                else:
                    assert r.json()["error"]["code"] in ("NOT_LEASE_HOLDER", "ACK_CONFLICT")
    ctx = c.app.state.ctx
    with ctx.store.read() as conn:
        seqs = [r[0] for r in conn.execute("SELECT seq FROM events ORDER BY seq")]
        unacked = conn.execute("SELECT count(*) FROM events WHERE acked_at IS NULL").fetchone()[0]
    assert len(seqs) == len(set(seqs)) == 6 and unacked == 0
    assert c.get("/v1/status").json()["counts"] == {"inserted": 6}


# --- acks ------------------------------------------------------------------------------------------------


def test_e18_ack_idempotent_and_conflict(c):
    [cid] = _captures(c, 1)
    d = Device(c)
    [ev] = d.poll()["events"]
    assert d.ack(ev["seq"], "inserted").status_code == 200
    assert d.ack(ev["seq"], "inserted").status_code == 200
    _err(d.ack(ev["seq"], "failed"), 409, "ACK_CONFLICT")
    assert c.get(f"/v1/captures/{cid}").json()["state"] == "inserted"


def test_e19_ack_validation(c):
    _captures(c, 1)
    d = Device(c)
    [ev] = d.poll()["events"]
    s = ev["seq"]
    _err(c.post(f"/v1/events/{s}/ack", json={"instance": "nope", "status": "inserted"}), 400, "BAD_REQUEST")
    _err(c.post(f"/v1/events/{s}/ack", json={"instance": d.instance, "status": "done"}), 400, "BAD_REQUEST")
    _err(c.post(f"/v1/events/{s}/ack", json={"instance": d.instance, "status": "failed"}), 400, "BAD_REQUEST")
    _err(c.post(f"/v1/events/{s}/ack", content=b"{"), 400, "BAD_REQUEST")
    _err(c.post("/v1/events/9999/ack", json={"instance": d.instance, "status": "inserted"}), 404, "NOT_FOUND")
    _err(
        c.post("/v1/events/abc/ack", json={"instance": d.instance, "status": "inserted"}), 400, "BAD_REQUEST"
    )


@pytest.mark.parametrize(
    "code,reason",
    [
        ("CLIP_CREATE_FAILED", "INSERT_FAILED"),
        ("WARP_FAILED", "WARP_FAILED"),
        ("PREVIOUS_INSERT_FAILED", "INSERT_FAILED"),
    ],
)
def test_e20_e21_failed_ack_is_red_and_alerted(c, monkeypatch, code, reason):
    from crate_capture import alerts

    calls = []
    monkeypatch.setattr(alerts, "notify", lambda **kw: calls.append(kw) or False)
    [cid] = _captures(c, 1)
    calls.clear()
    d = Device(c)
    [ev] = d.poll()["events"]
    r = d.ack(ev["seq"], "failed", error={"code": code, "message": "m"}, readback={"track_name": "x"})
    assert r.status_code == 200
    body = c.get(f"/v1/captures/{cid}").json()
    contracts.validate("capture", body)
    assert body["state"] == "insert_failed" and body["level"] == "red" and body["needs_review"] is True
    assert reason in body["result"]["system"]["reasons"] and body["result"]["level"] == "red"
    assert body["last_error"] == {"code": code, "message": "m"}
    assert len(calls) == 1 and calls[0]["capture_id"] == cid and reason in calls[0]["reasons"]
    codes = [e["code"] for e in c.get("/v1/status").json()["last_errors"]]
    assert reason in codes and "ALERT_FAILED" in codes


def test_e22_inserted_and_readback_cap(c):
    [cid] = _captures(c, 1)
    d = Device(c)
    [ev] = d.poll()["events"]
    big = {"instance": d.instance, "status": "inserted", "readback": {"x": "a" * 70_000}}
    _err(c.post(f"/v1/events/{ev['seq']}/ack", json=big), 413, "TOO_LARGE")
    assert d.ack(ev["seq"], "duplicate", readback={"track_name": "t"}).status_code == 200
    assert c.get(f"/v1/captures/{cid}").json()["state"] == "inserted"
    ctx = c.app.state.ctx
    with ctx.store.read() as conn:
        assert json.loads(conn.execute("SELECT ack_body FROM events").fetchone()[0])["readback"] == {
            "track_name": "t"
        }


def test_e23_e29_redelivery_after_device_crash_same_bytes(c):
    [cid] = _captures(c, 1)
    d = Device(c)
    [ev1] = d.poll()["events"]
    restarted = Device(c, instance=d.instance)  # same persisted uuid, lost state
    [ev2] = restarted.poll(after=0)["events"]
    assert ev1 == ev2
    assert restarted.ack(ev2["seq"], "duplicate").status_code == 200
    assert c.get(f"/v1/captures/{cid}").json()["state"] == "inserted"
    assert c.get("/v1/captures").json()["captures"].__len__() == 1


def test_superseded_ack_does_not_change_state(c):
    [cid] = _captures(c, 1)
    d = Device(c)
    [ev] = d.poll()["events"]
    d.ack(ev["seq"], "inboxed")
    seq2 = c.post(f"/v1/captures/{cid}/redeliver", json={"force": True}).json()["seq"]
    d.ack(seq2, "inserted")
    assert c.get(f"/v1/captures/{cid}").json()["state"] == "inserted"


def test_e25_retention(c, clock):
    ids = _captures(c, 2)
    d = Device(c)
    evs = d.poll()["events"]
    d.ack(evs[0]["seq"])
    _review_changed(c, ids[0])
    d.poll(after=evs[-1]["seq"])
    clock.advance(31 * 86400)
    ctx = c.app.state.ctx
    with ctx.store.tx() as conn:
        n = events.prune(conn, ctx.cfg, ctx.now())
        left = [(r[0], r[1]) for r in conn.execute("SELECT seq, type FROM events")]
    assert n == 1  # the acked insert; the unacked one and anything above the cursor stay
    assert (evs[1]["seq"], "capture.insert") in left
    with ctx.store.tx() as conn:
        new = events.append_review_changed(conn, ids[0], ctx.now())
    assert new > max(s for s, _ in left)  # H03: seqs never reused


@pytest.mark.parametrize("after", [-5, 10**9])
def test_e26_weird_after_never_skips_unacked(c, after):
    _captures(c, 1)
    assert len(Device(c).poll(after=after)["events"]) == 1


def test_e26_garbage_after(c):
    _err(
        c.get("/v1/events", params={"role": "inserter", "instance": str(uuid.uuid4()), "after": "x"}),
        400,
        "BAD_REQUEST",
    )


def test_e28_bad_role_or_instance(c):
    for params in (
        {"role": "boss", "instance": str(uuid.uuid4())},
        {"role": "inserter", "instance": "x"},
        {"instance": str(uuid.uuid4())},
        {"role": "inserter"},
    ):
        _err(c.get("/v1/events", params=params | {"timeout": 0}), 400, "BAD_REQUEST")


def test_h02_cursor_monotonic_random_acks(c):
    import random

    _captures(c, 15)
    d = Device(c)
    rng = random.Random(1)
    pending = [e["seq"] for e in d.poll()["events"]]
    last = 0
    while pending:
        s = pending.pop(rng.randrange(len(pending)))
        d.ack(s, rng.choice(["inserted", "duplicate", "inboxed", "failed"]))
        cur = _cursor(c)
        assert cur >= last
        if pending:
            assert cur == min(pending) - 1
        last = cur
    st = c.get("/v1/status").json()
    assert st["unacked_events"] == 0 and sum(st["counts"].values()) == 15
    assert set(st["counts"]) <= {"inserted", "inboxed", "insert_failed"}
