"""F16 bench: insert latency with sync off / on (folder present) / on (folder absent), a copy of 20
captures, and an outage + recovery. Temp dirs only.

Run: cd service && uv run --frozen python ../.team/features/F16/bench_sync.py
"""

from __future__ import annotations

import hashlib
import statistics
import sys
import tempfile
import time
from dataclasses import replace
from pathlib import Path

SERVICE = Path(__file__).resolve().parents[3] / "service"
sys.path.insert(0, str(SERVICE / "tests"))

from unit.api.helpers import config_for, make_client, meta_for, upload, wav  # noqa: E402

from crate_capture import sync  # noqa: E402

RATE = 48000


def sha(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        while b := f.read(1 << 20):
            h.update(b)
    return h.hexdigest()


def one(client, seconds: int, seed: int) -> tuple[str, float]:
    """Upload a capture; seconds from the upload start to the insert event (state ``delivering``)."""
    frames = seconds * RATE
    audio = wav(frames=frames, seed=seed)
    meta = meta_for(audio, frames=frames, region=(frames // 2, frames // 2 + 8 * RATE))
    cid = meta["capture_id"]
    store = client.app.state.ctx.store
    t0 = time.perf_counter()
    r = upload(client, meta, audio)
    assert r.status_code == 202, r.text
    while True:
        with store.read() as conn:
            st = conn.execute("SELECT state FROM captures WHERE capture_id=?", (cid,)).fetchone()[0]
        if st == "delivering":
            return cid, time.perf_counter() - t0
        time.sleep(0.0005)


def wait_synced(client, ids, timeout=120.0) -> float:
    t0 = time.perf_counter()
    store = client.app.state.ctx.store
    marks = ",".join("?" * len(ids))
    while True:
        with store.read() as conn:
            n = conn.execute(
                f"SELECT count(*) FROM captures WHERE synced_at IS NOT NULL AND capture_id IN ({marks})", ids
            ).fetchone()[0]
        if n == len(ids):
            return time.perf_counter() - t0
        if time.perf_counter() - t0 > timeout:
            raise SystemExit(f"only {n}/{len(ids)} synced")
        time.sleep(0.005)


def verify(client, root: Path, ids) -> int:
    store = client.app.state.ctx.store
    n = 0
    for cid in ids:
        with store.read() as conn:
            d = Path(conn.execute("SELECT dir FROM captures WHERE capture_id=?", (cid,)).fetchone()[0])
        dst = root.joinpath(*d.parts[-3:])
        src = {p.name: sha(p) for p in d.iterdir()}
        got = {p.name: sha(p) for p in dst.iterdir()}
        assert src == got, (cid, src.keys(), got.keys())
        n += len(src)
    return n


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, round(q * (len(xs) - 1)))]


def latency(base: Path, seconds: int, rounds: int, per_block: int) -> None:
    modes = ["off", "present", "absent"]
    lat: dict[str, list[float]] = {m: [] for m in modes}
    enq: dict[str, list[float]] = {m: [] for m in modes}
    real_conf, real_enq = sync.configure, sync.enqueue
    for r in range(rounds):
        for m in modes if r % 2 == 0 else reversed(modes):
            home = base / f"lat-{m}-{r}"
            home.mkdir()
            root = home / "Cloud"
            if m == "present":
                root.mkdir()
            cfg = config_for(home)
            if m != "off":
                cfg = replace(cfg, sync_dir=root)
            times = enq[m]

            def conf(ctx, _t=times):
                t = time.perf_counter()
                real_conf(ctx)
                _t.append(time.perf_counter() - t)

            def enqueue(cid, _t=times):
                t = time.perf_counter()
                real_enq(cid)
                _t[-1] += time.perf_counter() - t

            sync.configure, sync.enqueue = conf, enqueue
            try:
                with make_client(home, cfg=cfg) as c:
                    for i in range(per_block):
                        lat[m].append(one(c, seconds, r * 100 + i)[1])
                    sync.shutdown()
            finally:
                sync.configure, sync.enqueue = real_conf, real_enq
    base_med = statistics.median(lat["off"])
    base_p95 = pct(lat["off"], 0.95)
    print(f"\n## Latency: upload -> insert event, {seconds} s buffers, n={len(lat['off'])} per mode")
    print("| mode | median ms | p95 ms | vs off (median) | vs off (p95) | configure+enqueue median / max us |")
    print("|---|---|---|---|---|---|")
    for m in modes:
        med, p95 = statistics.median(lat[m]), pct(lat[m], 0.95)
        e = enq[m][1:] or enq[m]  # the first call per app starts the worker thread
        print(
            f"| {m} | {med * 1e3:.1f} | {p95 * 1e3:.1f} | {100 * (med / base_med - 1):+.1f}% |"
            f" {100 * (p95 / base_p95 - 1):+.1f}% | {statistics.median(e) * 1e6:.0f} / {max(enq[m]) * 1e6:.0f} |"
        )


def copy20(base: Path, seconds: int) -> None:
    home = base / "copy20"
    home.mkdir()
    root = home / "Cloud"
    root.mkdir()
    with make_client(home, cfg=replace(config_for(home), sync_dir=root)) as c:
        ids = [one(c, seconds, 1000 + i)[0] for i in range(20)]
        t = wait_synced(c, ids)
        files = verify(c, root, ids)
        mb = sum(p.stat().st_size for p in root.rglob("*") if p.is_file()) / 1e6
        cur = sync.current()
        sync.shutdown()
    print(f"\n## Copy of 20 captures ({seconds} s buffers) to a temp dir")
    print(f"- {files} files, {mb:.0f} MB, all sha256 equal; attempts per capture max {max(cur.attempts.values())}")
    print(f"- drain after the last upload: {t:.2f} s")


def outage(base: Path, seconds: int) -> None:
    home = base / "outage"
    home.mkdir()
    root = home / "Cloud" / "crate"
    with make_client(home, cfg=replace(config_for(home), sync_dir=root)) as c:
        ids = [one(c, seconds, 2000 + i)[0] for i in range(20)]
        time.sleep(1.0)  # > sync.QUIET_S: the deferred attempt has run
        st = c.get("/v1/status").json()
        errs = [e for e in st["last_errors"] if e["code"].startswith("SYNC_")]
        cur = sync.current()
        attempts_down = sum(cur.attempts.values())
        created = root.exists() or root.parent.exists()
        root.mkdir(parents=True)  # the folder appears (volume mounted / cloud app started)
        t0 = time.perf_counter()
        cur.kick(rescan=True)  # stands in for the next sync_retry_s tick
        wait_synced(c, ids)
        t = time.perf_counter() - t0
        files = verify(c, root, ids)
        st2 = c.get("/v1/status").json()
        sync.shutdown()
    print("\n## Outage and recovery (20 captures, folder absent, then created)")
    print(f"- while absent: sync_backlog {st['sync_backlog']}, root created by us: {created}, copy attempts {attempts_down}")
    print(f"- last_errors: {[(e['code'], e['count']) for e in errs]}")
    print(f"- after the folder appears: all 20 synced in {t:.2f} s, {files} files sha256 equal, backlog {st2['sync_backlog']}")


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="f16-bench-") as tmp:
        base = Path(tmp)
        latency(base, seconds=30, rounds=int(sys.argv[1]) if len(sys.argv) > 1 else 10, per_block=5)
        copy20(base, seconds=180)
        outage(base, seconds=30)


if __name__ == "__main__":
    main()
