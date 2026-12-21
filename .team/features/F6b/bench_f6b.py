"""F6b bench: real `crate-capture serve`, default config (TTL 20 s, renew 5 s, F8 poll timeout 25 s).

Run from service/: uv run python ../.team/features/F6b/bench_f6b.py
A = old Node instance, B = new Node instance after a restart; both poll role=inserter, timeout 25 like F8.
"""

import httpx
import os, signal, subprocess, sys, tempfile, threading, time, uuid
from pathlib import Path

sys.path[:0] = ["tests", "tests/integration/events"]
from test_f6_chaos import Service, free_port  # noqa: E402
from unit.api.helpers import meta_for, wav  # noqa: E402

POLLER = (
    "import sys,httpx\nwhile True:\n"
    " httpx.get(sys.argv[1]+'/v1/events',params={'role':'inserter','instance':sys.argv[2],'timeout':25},timeout=40)"
)


def first_insert(svc, inst, t0, out):
    while True:
        q = {"role": "inserter", "instance": inst, "timeout": 25}
        b = httpx.get(svc.base + "/v1/events", params=q, timeout=40).json()
        if b["lease"] == "inserter" and b["events"]:
            out.append(time.monotonic() - t0)
            return


def wait_holder(svc, inst):
    while (svc.get("/v1/status").json()["inserter"] or {}).get("instance") != inst:
        time.sleep(0.05)


def scenario(release: bool) -> float:
    home = Path(tempfile.mkdtemp())
    svc = Service(home, free_port())
    svc.start()
    try:
        a, b = str(uuid.uuid4()), str(uuid.uuid4())
        p = subprocess.Popen([sys.executable, "-c", POLLER, svc.base, a])
        wait_holder(svc, a)
        time.sleep(30)  # A parked past the TTL (poll 25 s > TTL 20 s): must still hold
        assert svc.get("/v1/status").json()["inserter"]["instance"] == a, "holder lost lease while parked"
        audio = wav(seed=1)
        meta = meta_for(audio)
        os.kill(p.pid, signal.SIGKILL)  # Node dies / restarts
        p.wait()
        t0 = time.monotonic()
        if release:  # clean shutdown path: F8 stop() aborts its poll, then releases
            svc.post("/v1/lease/release", json={"instance": a})
        out: list[float] = []
        th = threading.Thread(target=first_insert, args=(svc, b, t0, out))
        th.start()
        assert svc.upload(meta, audio).status_code == 202
        th.join(60)
        return out[0]
    finally:
        svc.stop()


if __name__ == "__main__":
    n = int(os.environ.get("N", "3"))
    for release in (True, False):
        r = [scenario(release) for _ in range(n)]
        print(f"release={release}: restart -> first insert of new instance: "
              + ", ".join(f"{x:.2f}" for x in r) + f" s (max {max(r):.2f})")
