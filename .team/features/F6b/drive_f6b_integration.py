"""F6b integration driver: real `crate-capture serve` on port 47897, temp HOME, fake devices."""
import json, os, signal, subprocess, sys, tempfile, threading, time, uuid
from pathlib import Path
import httpx

WT = "/tmp/scratch/scratchpad/wt-f6b/service"
sys.path[:0] = [WT + "/tests"]
from unit.api.helpers import meta_for, wav  # noqa

PORT = 47897
assert PORT != 47823
BASE = f"http://127.0.0.1:{PORT}"
PY = WT + "/.venv/bin/python"
T0 = time.monotonic()


def log(*a):
    print(f"[{time.monotonic()-T0:7.1f}s]", *a, flush=True)


class Svc:
    def __init__(self):
        self.home = Path(tempfile.mkdtemp(prefix="f6b-home-"))
        self.proc = None
        self.seed = 0

    def start(self):
        env = os.environ | {"HOME": str(self.home), "CRATE_CAPTURE_PORT": str(PORT)}
        env.pop("CRATE_FAULT", None)
        self.proc = subprocess.Popen([PY, "-m", "crate_capture.cli", "serve"], env=env,
                                     stdout=subprocess.DEVNULL, stderr=open(self.home / "stderr.log", "ab"))
        end = time.monotonic() + 30
        while time.monotonic() < end:
            try:
                if httpx.get(BASE + "/v1/health", timeout=0.5).status_code == 200:
                    return
            except httpx.TransportError:
                time.sleep(0.05)
        raise RuntimeError("no start " + (self.home / "stderr.log").read_text()[-1500:])

    def stop(self, sig=signal.SIGTERM):
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(sig)
            try:
                self.proc.wait(15)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()

    def upload(self):
        self.seed += 1
        audio = wav(seed=self.seed)
        meta = meta_for(audio)
        r = httpx.post(BASE + "/v1/captures", timeout=30, files={
            "meta": (None, json.dumps(meta), "application/json"), "audio": ("b.wav", audio, "audio/wav")})
        assert r.status_code == 202, r.text
        return meta["capture_id"]


def poll(inst, after=0, timeout=0, role="inserter"):
    r = httpx.get(BASE + "/v1/events", params={"role": role, "instance": inst, "after": after, "timeout": timeout}, timeout=60)
    assert r.status_code == 200, r.text
    return r.json()


def ack(inst, seq, status="inserted"):
    return httpx.post(BASE + f"/v1/events/{seq}/ack", json={"instance": inst, "status": status}, timeout=30)


def release(inst, **kw):
    return httpx.post(BASE + "/v1/lease/release", json={"instance": inst}, timeout=10, **kw)


def holder():
    return httpx.get(BASE + "/v1/status", timeout=10).json()["inserter"]


def iid():
    return str(uuid.uuid4())


def inserts(b):
    return [e for e in b["events"] if e["type"] == "capture.insert"]


results = {}


def rec(name, ok, detail):
    results[name] = (ok, detail)
    log(("PASS " if ok else "FAIL ") + name + " :: " + detail)


def fresh():
    s = Svc()
    s.start()
    return s


def s1():
    s = fresh()
    try:
        executed, lock, stop = [], threading.Lock(), threading.Event()

        def dev(inst):
            after = 0
            while not stop.is_set():
                b = poll(inst, after, timeout=2)
                after = b["cursor"]
                if b["lease"] == "inserter":
                    for e in inserts(b):
                        with lock:
                            executed.append((inst, e["capture_id"]))
                        time.sleep(0.05)  # op list
                        ack(inst, e["seq"])
        a, b_ = iid(), iid()
        ths = [threading.Thread(target=dev, args=(i,)) for i in (a, b_)]
        [t.start() for t in ths]
        ids = []
        for _ in range(20):
            ids.append(s.upload())
            time.sleep(0.15)
        end = time.monotonic() + 30
        while time.monotonic() < end:
            with lock:
                if len(executed) >= 20:
                    break
            time.sleep(0.1)
        time.sleep(3)  # let any duplicate show up
        stop.set()
        [t.join() for t in ths]
        caps = [e[1] for e in executed]
        who = {e[0] for e in executed}
        states = [httpx.get(BASE + f"/v1/captures/{c}").json()["state"] for c in ids]
        ok = len(caps) == 20 and len(set(caps)) == 20 and set(caps) == set(ids) and all(x == "inserted" for x in states)
        rec("S1 2 devices x 20 captures", ok, f"executed={len(caps)} unique={len(set(caps))} devices_that_executed={len(who)} states={set(states)}")
    finally:
        s.stop()


def s2():
    s = fresh()
    try:
        a, b = iid(), iid()
        s.upload()
        ba = poll(a, 0, 5)
        assert ba["lease"] == "inserter" and len(inserts(ba)) == 1, ba
        seq = inserts(ba)[0]["seq"]
        t = time.monotonic()
        got_b, leases = [], []
        while time.monotonic() - t < 20:  # A runs a 20 s op list: no polls
            bb = poll(b, 0, 4)
            leases.append(bb["lease"])
            got_b += inserts(bb)
        r = ack(a, seq)
        rec("S2a 20 s op list + late ack", not got_b and r.status_code == 200,
            f"B leases={set(leases)} B got={len(got_b)} A ack={r.status_code} holder_is_A={holder()['instance']==a}")
        cid2 = s.upload()
        ba = poll(a, 0, 5)
        seq2 = inserts(ba)[0]["seq"]
        t = time.monotonic()
        got_b, leases = [], []
        while time.monotonic() - t < 36:  # op list longer than the TTL
            bb = poll(b, 0, 4)
            leases.append(bb["lease"])
            got_b += inserts(bb)
        r = ack(a, seq2)
        st = httpx.get(BASE + f"/v1/captures/{cid2}").json()["state"]
        rec("S2b 36 s op list (> TTL 30) + late ack", not got_b and r.status_code == 200 and st == "inserted",
            f"B leases={sorted(set(leases))} B got={len(got_b)} A ack={r.status_code} state={st}")
    finally:
        s.stop()


def s3():
    s = fresh()
    try:
        a, b = iid(), iid()
        assert poll(a, 0, 0)["lease"] == "inserter"
        out = {}

        def bpoll():
            out["b"] = poll(b, 0, 20)
            out["t"] = time.monotonic()
        th = threading.Thread(target=bpoll)
        th.start()
        time.sleep(1)
        t0 = time.monotonic()
        r = release(a)
        s.upload()
        th.join(25)
        bb2 = poll(b, 0, 5)
        out["t"] = time.monotonic()
        out["b2"] = bb2
        dt = out["t"] - t0
        rel = r.json()
        ok = rel["released"] is True and out["b"]["lease"] == "inserter" and len(inserts(out["b2"])) == 1 and dt < 1.0
        rec("S3 clean restart w/ release (B parked)", ok, f"release={rel} release->B got insert (incl. upload) {dt:.2f}s lease={out['b']['lease']}")
        b2 = iid()
        assert poll(b, 0, 0)["lease"] == "inserter"
        release(b)
        t0 = time.monotonic()
        s.upload()
        bb = poll(b2, 0, 10)
        dt = time.monotonic() - t0
        rec("S3b release, then fresh instance polls after upload", bb["lease"] == "inserter" and len(inserts(bb)) == 1 and dt < 1.0,
            f"{dt:.2f}s lease={bb['lease']}")
    finally:
        s.stop()


HOLDER_SRC = r"""
import sys, httpx, time
base, inst, mode = sys.argv[1], sys.argv[2], sys.argv[3]
if mode == "silent":
    b = httpx.get(base+'/v1/events', params={'role':'inserter','instance':inst,'timeout':10}, timeout=30).json()
    print('GOT', [e['capture_id'] for e in b['events']], flush=True)
    time.sleep(1e6)
else:
    while True:
        httpx.get(base+'/v1/events', params={'role':'inserter','instance':inst,'timeout':25}, timeout=40)
"""


def s4():
    s = fresh()
    try:
        a, b = iid(), iid()
        ids = [s.upload() for _ in range(3)]
        p = subprocess.Popen([PY, "-c", HOLDER_SRC, BASE, a, "silent"], stdout=subprocess.PIPE, text=True)
        line = p.stdout.readline()
        assert "GOT" in line, line
        time.sleep(1)
        os.kill(p.pid, signal.SIGKILL)
        p.wait()
        t_kill = time.monotonic()
        first_lease = first_events = None
        while time.monotonic() - t_kill < 90:
            bb = poll(b, 0, 3)
            now = time.monotonic() - t_kill
            if bb["lease"] == "inserter" and first_lease is None:
                first_lease = now
            if inserts(bb):
                first_events = (now, bb)
                break
        assert first_events, "never redelivered"
        evs = inserts(first_events[1])
        order_ok = [e["capture_id"] for e in evs] == ids
        flags = [e.get("redelivery") for e in evs]
        acks = [ack(b, e["seq"]).status_code for e in evs]
        rec("S4 kill -9 holder (silent mid-op-list, 3 unacked)",
            first_lease is not None and first_lease <= 36 and order_ok and all(f is True for f in flags) and acks == [200] * 3,
            f"B took lease {first_lease:.1f}s after kill (TTL 30 from A's last renewal, kill was ~1 s after); redelivered at {first_events[0]:.1f}s after kill; "
            f"order_ok={order_ok} redelivery_flags={flags} B acks={acks}")
    finally:
        s.stop()
    s = fresh()
    try:
        a, b = iid(), iid()
        p = subprocess.Popen([PY, "-c", HOLDER_SRC, BASE, a, "park"])
        while (holder() or {}).get("instance") != a:
            time.sleep(0.1)
        time.sleep(8)
        os.kill(p.pid, signal.SIGKILL)
        p.wait()
        t_kill = time.monotonic()
        took = None
        while time.monotonic() - t_kill < 60:
            bb = poll(b, 0, 3)
            if bb["lease"] == "inserter":
                took = time.monotonic() - t_kill
                break
        rec("S4b kill -9 parked holder, contender polls as inserter", took is not None and took <= 36,
            f"takeover {took:.1f}s after kill")
    finally:
        s.stop()


def s5():
    s = fresh()
    try:
        a, b = iid(), iid()
        cid = s.upload()
        ba = poll(a, 0, 5)
        seq = inserts(ba)[0]["seq"]
        first_flag = inserts(ba)[0].get("redelivery")
        bo = poll(b, 0, 0)
        r = release(a).json()
        t0 = time.monotonic()
        bb = poll(b, 0, 5)
        dt = time.monotonic() - t0
        ev = inserts(bb)
        ra = ack(a, seq)
        rb = ack(b, seq)
        st = httpx.get(BASE + f"/v1/captures/{cid}").json()["state"]
        ok = (bo["lease"] == "observer" and r["released"] and bb["lease"] == "inserter" and len(ev) == 1
              and ev[0].get("redelivery") is True and not first_flag and ra.status_code == 409 and rb.status_code == 200 and st == "inserted")
        rec("S5 release while in flight", ok,
            f"first delivery redelivery flag={first_flag}; B before release lease={bo['lease']}; after: lease={bb['lease']} events={len(ev)} redelivery={ev[0].get('redelivery') if ev else None} in {dt:.2f}s; "
            f"A late ack={ra.status_code} {ra.json().get('error',{}).get('code')}; B ack={rb.status_code}; state={st}")
    finally:
        s.stop()


def s6():
    for sig in (signal.SIGTERM, signal.SIGKILL):
        s = fresh()
        try:
            a, b = iid(), iid()
            cid = s.upload()
            cid_b = s.upload()
            ba = poll(a, 0, 5)
            seq = inserts(ba)[0]["seq"]
            s.stop(sig)
            s.start()
            h = holder()
            bb = poll(b, 0, 0)
            ra = poll(a, 0, 0)
            ev_a = inserts(ra)
            r = ack(a, seq)
            for e in ev_a:
                if e["seq"] != seq:
                    ack(a, e["seq"])
            states = [httpx.get(BASE + f"/v1/captures/{c}").json()["state"] for c in (cid, cid_b)]
            ok = (bb["lease"] == "observer" and not inserts(bb) and ra["lease"] == "inserter" and r.status_code == 200
                  and (h or {}).get("instance") == a and states == ["inserted", "inserted"])
            rec(f"S6 service restart in flight ({sig.name})", ok,
                f"holder after restart is A={(h or {}).get('instance')==a}; B lease={bb['lease']} B events={len(inserts(bb))}; "
                f"A repoll lease={ra['lease']} events={[(e['seq'], e.get('redelivery')) for e in ev_a]}; A ack={r.status_code}; states={states}")
        except Exception as e:
            import traceback; traceback.print_exc()
            rec(f"S6 ({sig.name})", False, f"EXC {e!r}")
        finally:
            s.stop()


def s7():
    s = fresh()
    try:
        a, b, c = iid(), iid(), iid()
        r0 = release(a).json()
        poll(a, 0, 0)
        pb = poll(b, 0, 0)
        rb = release(b).json()
        rc = release(c).json()
        h = holder()
        s.upload()
        pa = poll(a, 0, 2)
        bad_ct = httpx.post(BASE + "/v1/lease/release", content=json.dumps({"instance": a}), headers={"content-type": "text/plain"})
        bad_id = httpx.post(BASE + "/v1/lease/release", json={"instance": "nope"})
        bad_body = httpx.post(BASE + "/v1/lease/release", content=b"{", headers={"content-type": "application/json"})
        bad_origin = httpx.post(BASE + "/v1/lease/release", json={"instance": a}, headers={"Origin": "https://evil.example"})
        h2 = holder()
        again = release(a).json()
        again2 = release(a).json()
        ok = (not r0["released"] and pb["lease"] == "observer" and not rb["released"] and not rc["released"]
              and h["instance"] == a and h2["instance"] == a and pa["lease"] == "inserter" and len(inserts(pa)) == 1
              and again["released"] is True and again2["released"] is False
              and bad_ct.status_code == 400 and bad_id.status_code == 400 and bad_body.status_code == 400
              and bad_origin.status_code in (400, 403))
        rec("S7 release by non-holder is a no-op", ok,
            f"none-held={r0['released']} observer={rb['released']} unknown={rc['released']} holder_kept={h['instance']==a}/{h2['instance']==a} "
            f"A still gets insert={len(inserts(pa))}; release twice={again['released']},{again2['released']}; "
            f"bad ct/id/json/origin={bad_ct.status_code}/{bad_id.status_code}/{bad_body.status_code}/{bad_origin.status_code}")
    finally:
        s.stop()


def s8():
    s = fresh()
    try:
        a, b = iid(), iid()
        cid = s.upload()
        ba = poll(a, 0, 5)
        seq = inserts(ba)[0]["seq"]
        t_deliv = time.monotonic()
        late = None
        while time.monotonic() - t_deliv < 90:
            bb = poll(b, 0, 4)
            el = time.monotonic() - t_deliv
            if inserts(bb):
                late = (el, inserts(bb)[0])
                break
        assert late, "no redelivery"
        ra = ack(a, seq)
        rb = ack(b, late[1]["seq"])
        st = httpx.get(BASE + f"/v1/captures/{cid}").json()["state"]
        ok = 59.5 <= late[0] <= 66 and late[1].get("redelivery") is True and ra.status_code == 409 and rb.status_code == 200 and st == "inserted"
        rec("S8 late ack after in-flight timeout", ok,
            f"B got redelivery at {late[0]:.1f}s (flag={late[1].get('redelivery')}); A late ack={ra.status_code} {ra.json().get('error',{}).get('code')}; B ack={rb.status_code}; state={st}")
    finally:
        s.stop()
    s = fresh()
    try:
        a = iid()
        s.upload()
        ba = poll(a, 0, 5)
        seq2 = inserts(ba)[0]["seq"]
        time.sleep(62)
        r = ack(a, seq2)
        rec("S8b late ack at 62 s when nobody took it (info)", r.status_code == 200, f"A ack={r.status_code} (insert still bound to A)")
    finally:
        s.stop()


if __name__ == "__main__":
    which = sys.argv[1:] or ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]
    for n in which:
        log("=== " + n)
        try:
            globals()[n]()
        except Exception as e:
            import traceback; traceback.print_exc()
            rec(n, False, f"EXC {type(e).__name__}: {e}")
    print(json.dumps({k: v[0] for k, v in results.items()}, indent=1))
