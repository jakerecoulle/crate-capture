"""F6 bench: real `crate-capture serve` subprocesses in a tmp HOME.

Run from service/:  uv run --frozen python ../.team/features/F6/bench_f6.py [--quick]
Prints JSON sections; bench.md quotes them.
"""

from __future__ import annotations

import hashlib
import json
import random
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

import httpx

SERVICE = Path(__file__).resolve().parents[3] / "service"
sys.path[:0] = [str(SERVICE / "tests"), str(SERVICE / "tests/integration/events")]

from test_f6_chaos import Service, free_port  # noqa: E402
from unit.api.helpers import meta_for, wav  # noqa: E402

QUICK = "--quick" in sys.argv


def section(name, data):
    print(f"\n## {name}\n" + json.dumps(data, indent=1))
    sys.stdout.flush()


def new_service():
    home = Path(tempfile.mkdtemp(prefix="f6bench-"))
    return Service(home, free_port())


def db(home):
    return sqlite3.connect(home / "Library/Application Support/crate-capture/state.sqlite")


def rss_kb(pid):
    out = subprocess.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return int(out) if out else 0


def capture(seconds, rate=48000, seed=0):
    frames = int(seconds * rate)
    audio = wav(frames=frames, rate=rate, seed=seed)
    return audio, meta_for(audio, frames=frames, rate=rate, region=(frames - rate * min(5, seconds), frames))


# 1. big uploads: wall time + peak RSS ------------------------------------------------------------------


def bench_big():
    svc = new_service()
    svc.start()
    out = []
    try:
        for secs, rate in ((180, 48000), (180, 96000)):
            audio, meta = capture(secs, rate)
            peak = [rss_kb(svc.proc.pid)]
            stop = threading.Event()

            def sample(peak=peak, stop=stop):
                while not stop.is_set():
                    peak.append(rss_kb(svc.proc.pid))
                    time.sleep(0.01)

            th = threading.Thread(target=sample)
            th.start()
            t0 = time.monotonic()
            r = svc.upload(meta, audio)
            t_ack = time.monotonic() - t0
            dev = str(uuid.uuid4())
            evs = []
            while not evs:
                evs = svc.poll(dev, timeout=5)["events"]
            t_event = time.monotonic() - t0
            svc.post(f"/v1/events/{evs[0]['seq']}/ack", json={"instance": dev, "status": "inserted"})
            stop.set()
            th.join()
            out.append({
                "audio": f"{secs} s {rate} Hz stereo s24",
                "bytes": len(audio),
                "status": r.status_code,
                "upload_to_202_s": round(t_ack, 3),
                "upload_to_event_s": round(t_event, 3),
                "rss_before_mb": round(peak[0] / 1024, 1),
                "rss_peak_mb": round(max(peak) / 1024, 1),
                "clip_len_s": evs[0]["payload"]["clip_len_s"],
            })
    finally:
        svc.stop()
    section("1. 180 s uploads (persist + stub)", out)


# 2. persist-before-ack under random SIGKILL ------------------------------------------------------------


def bench_kill(rounds):
    results = []
    for rnd in range(rounds):
        svc = new_service()
        svc.start()
        caps = [capture(60, seed=rnd * 100 + i) for i in range(12)]  # 17 MB each
        acked = []
        dead = threading.Event()

        def client(caps=caps, acked=acked, svc=svc, dead=dead):
            for audio, meta in caps:
                try:
                    r = svc.upload(meta, audio)
                    if r.status_code in (200, 202):
                        acked.append(meta["capture_id"])
                except httpx.TransportError:
                    dead.set()
                    return

        th = threading.Thread(target=client)
        th.start()
        time.sleep(random.uniform(0.05, 1.2))
        svc.proc.send_signal(signal.SIGKILL)
        svc.proc.wait()
        th.join()
        con = db(svc.home)
        rows = {r[0]: (r[1], r[2]) for r in con.execute("SELECT capture_id, sha256, dir FROM captures")}
        con.close()
        lost = [c for c in acked if c not in rows]
        bad_bytes = [c for c, (sha, d) in rows.items()
                     if hashlib.sha256((Path(d) / "buffer.wav").read_bytes()).hexdigest() != sha]
        tmp_left = len(list((svc.home / "Music/crate-capture/library/.tmp").iterdir()))
        # restart; the extension retries everything that has no 2xx (and, harmlessly, the rest)
        svc.start()
        tmp_after = len(list((svc.home / "Music/crate-capture/library/.tmp").iterdir()))
        codes = [svc.upload(m, a).status_code for a, m in caps]
        dev = str(uuid.uuid4())
        got = []
        deadline = time.monotonic() + 20
        while len(got) < len(caps) and time.monotonic() < deadline:
            for e in svc.poll(dev, timeout=2)["events"]:
                got.append(e["capture_id"])
                svc.post(f"/v1/events/{e['seq']}/ack", json={"instance": dev, "status": "inserted"})
        st = svc.get("/v1/status").json()
        svc.stop()
        results.append({
            "acked_before_kill": len(acked),
            "rows_after_kill": len(rows),
            "acked_but_lost": len(lost),
            "rows_with_wrong_bytes": len(bad_bytes),
            "tmp_left_by_kill": tmp_left,
            "tmp_after_restart": tmp_after,
            "retry_codes": {str(k): codes.count(k) for k in sorted(set(codes))},
            "events_delivered": len(got),
            "distinct_captures_delivered": len(set(got)),
            "order_matches_upload": got == [m["capture_id"] for _, m in caps],
            "final_counts": st["counts"],
        })
    summary = {
        "rounds": rounds,
        "acked_but_lost_total": sum(r["acked_but_lost"] for r in results),
        "wrong_bytes_total": sum(r["rows_with_wrong_bytes"] for r in results),
        "duplicate_events_total": sum(r["events_delivered"] - r["distinct_captures_delivered"] for r in results),
        "all_inserted_exactly_once": all(r["final_counts"] == {"inserted": 12} for r in results),
        "tmp_swept_every_restart": all(r["tmp_after_restart"] == 0 for r in results),
        "order_preserved_rounds": sum(r["order_matches_upload"] for r in results),
    }
    section("2. persist-before-ack under random SIGKILL (per round)", results)
    section("2b. summary", summary)


# 3. ordering: 200 captures, two restarts ---------------------------------------------------------------


def bench_order(n):
    svc = new_service()
    svc.start()
    ids = []
    t0 = time.monotonic()
    for i in range(n):
        audio, meta = capture(5, seed=10_000 + i)
        assert svc.upload(meta, audio).status_code == 202
        ids.append(meta["capture_id"])
        if i in (n // 3, 2 * n // 3):
            svc.stop()
            svc.start()
    t_up = time.monotonic() - t0
    dev = str(uuid.uuid4())
    got = []
    while len(got) < n:
        b = svc.poll(dev, timeout=5)
        for e in b["events"]:
            got.append((e["seq"], e["capture_id"]))
            svc.post(f"/v1/events/{e['seq']}/ack", json={"instance": dev, "status": "inserted"})
    st = svc.get("/v1/status").json()
    svc.stop()
    section("3. ordering", {
        "captures": n,
        "restarts_during_upload": 2,
        "upload_wall_s": round(t_up, 2),
        "events": len(got),
        "seq_strictly_increasing": all(a[0] < b[0] for a, b in zip(got, got[1:], strict=False)),
        "capture_order_equals_upload_order": [c for _, c in got] == ids,
        "final_counts": st["counts"],
        "unacked_events": st["unacked_events"],
    })


# 4. restart cursor -------------------------------------------------------------------------------------


def bench_cursor():
    svc = new_service()
    svc.start()
    ids = []
    for i in range(10):
        audio, meta = capture(3, seed=20_000 + i)
        svc.upload(meta, audio)
        ids.append(meta["capture_id"])
    dev = str(uuid.uuid4())
    evs = []
    while len(evs) < 10:  # an unacked insert is re-sent on every poll whatever `after` says: dedupe
        for e in svc.poll(dev, after=evs[-1]["seq"] if evs else 0, timeout=5)["events"]:
            if e["seq"] not in {x["seq"] for x in evs}:
                evs.append(e)
    acked = [evs[i] for i in (0, 1, 2, 4, 6)]
    for e in acked:
        svc.post(f"/v1/events/{e['seq']}/ack", json={"instance": dev, "status": "inserted"})
    con = db(svc.home)
    cursor_before = con.execute("SELECT seq FROM cursors").fetchone()[0]
    con.close()
    svc.proc.send_signal(signal.SIGKILL)
    svc.proc.wait()
    svc.start()
    fresh = str(uuid.uuid4())
    time.sleep(0.1)
    redelivered = svc.poll(fresh, after=0, timeout=0)
    expected = [e["seq"] for e in evs if e not in acked]
    for e in redelivered["events"]:
        svc.post(f"/v1/events/{e['seq']}/ack", json={"instance": fresh, "status": "duplicate"})
    con = db(svc.home)
    cursor_after = con.execute("SELECT seq FROM cursors").fetchone()[0]
    con.close()
    t16 = svc.poll(str(uuid.uuid4()), after=0, timeout=0)["events"]
    st = svc.get("/v1/status").json()
    svc.stop()
    section("4. restart cursor (SIGKILL with acks 1,2,3,5,7 of 10)", {
        "cursor_before_kill": cursor_before,
        "first_unacked_seq": expected[0],
        "redelivered_after_restart": [e["seq"] for e in redelivered["events"]],
        "expected_unacked": expected,
        "fresh_device_lease": redelivered["lease"],
        "cursor_after_all_acked": cursor_after,
        "t16_fresh_device_after_0": t16,
        "final_counts": st["counts"],
    })


# 5. transcript: lease, stale -> inbox -> redeliver -----------------------------------------------------


def bench_transcript():
    svc = new_service()
    svc.start()
    log = []

    def step(what, r):
        body = r.json() if r.headers.get("content-type", "").startswith("application/json") else r.text
        log.append({"step": what, "status": r.status_code, "body": body})
        return body

    st0 = step("GET /v1/status (empty)", svc.get("/v1/status"))
    step("GET /v1/ready", svc.get("/v1/ready"))
    audio, meta = capture(4, seed=1)
    step("POST /v1/captures (Live closed: no inserter has polled)", svc.upload(meta, audio))
    time.sleep(0.3)
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    ra = svc.get("/v1/events", params={"role": "inserter", "instance": a, "timeout": 0})
    ev = step("device A polls", ra)["events"][0]
    rb = svc.get("/v1/events", params={"role": "inserter", "instance": b, "timeout": 0})
    step("device B polls as inserter -> observer (sticky lease)", rb)
    step("device B acks -> 409", svc.post(f"/v1/events/{ev['seq']}/ack", json={"instance": b, "status": "inboxed"}))
    step("device A acks the stale event inboxed",
         svc.post(f"/v1/events/{ev['seq']}/ack", json={"instance": a, "status": "inboxed"}))
    step("GET /v1/captures?state=inboxed", svc.get("/v1/captures", params={"state": "inboxed"}))
    r = step("Inbox -> Insert (redeliver force)",
             svc.post(f"/v1/captures/{meta['capture_id']}/redeliver", json={"force": True}))
    ev2 = step("device A polls", svc.get("/v1/events", params={"role": "inserter", "instance": a,
                                                                "after": ev["seq"], "timeout": 0}))["events"][0]
    assert ev2["seq"] == r["seq"]
    step("device A acks inserted", svc.post(f"/v1/events/{ev2['seq']}/ack", json={"instance": a, "status": "inserted"}))
    step("GET /v1/status (after)", svc.get("/v1/status"))
    svc.stop()
    for entry in log:  # keep the transcript readable
        if isinstance(entry["body"], dict) and "events" in entry["body"]:
            for e in entry["body"]["events"]:
                e["payload"] = {k: e["payload"][k] for k in ("clip_name", "level", "reasons", "clip_len_s")}
        if isinstance(entry["body"], dict) and "captures" in entry["body"]:
            entry["body"] = {"captures": [{k: c[k] for k in ("capture_id", "state", "level", "needs_review")}
                                          for c in entry["body"]["captures"]]}
    section("5. fake-device transcript", log)
    return st0


# 6. long-poll wake latency on the real server ----------------------------------------------------------


def bench_wake(n):
    svc = new_service()
    svc.start()
    dev = str(uuid.uuid4())
    svc.poll(dev)
    lat_event, lat_wake = [], []
    for i in range(n):
        audio, meta = capture(1, seed=30_000 + i)
        res = {}

        def park(res=res):
            b = svc.poll(dev, after=10**9, timeout=10)
            res["t"] = time.monotonic()
            res["b"] = b

        th = threading.Thread(target=park)
        th.start()
        time.sleep(0.1)
        t0 = time.monotonic()
        svc.upload(meta, audio)
        t_ack = time.monotonic()
        th.join()
        lat_event.append(res["t"] - t0)
        lat_wake.append(res["t"] - t_ack)
        for e in res["b"]["events"]:
            svc.post(f"/v1/events/{e['seq']}/ack", json={"instance": dev, "status": "inserted"})
    svc.stop()
    section("6. upload -> parked long-poll returns (real server)", {
        "trials": n,
        "post_start_to_event_ms": {"max": round(max(lat_event) * 1000, 1),
                                   "median": round(sorted(lat_event)[n // 2] * 1000, 1)},
        "after_202_to_event_ms (stub cut + txn + wake)": {"max": round(max(lat_wake) * 1000, 1),
                                                         "median": round(sorted(lat_wake)[n // 2] * 1000, 1)},
    })


if __name__ == "__main__":
    random.seed(6)
    bench_transcript()
    bench_big()
    bench_wake(20)
    bench_cursor()
    bench_order(60 if QUICK else 200)
    bench_kill(3 if QUICK else 10)
