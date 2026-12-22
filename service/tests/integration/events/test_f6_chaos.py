"""Real ``crate-capture serve`` subprocess, killed with SIGKILL at named points (test plan C01-C05, E24, A01).

``CRATE_FAULT=<point>`` makes the service SIGKILL itself at that point (``config.fault``).
"""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

import httpx
import pytest
from unit.api.helpers import meta_for, wav

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX signals")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Service:
    def __init__(self, home: Path, port: int):
        self.home, self.port = home, port
        self.proc: subprocess.Popen | None = None
        self.base = f"http://127.0.0.1:{port}"

    def start(self, fault: str | None = None) -> None:
        env = os.environ | {
            "HOME": str(self.home),
            "CRATE_CAPTURE_PORT": str(self.port),
            # F12: the real pipeline with fake models (CI never loads weights)
            "CRATE_ANALYZER_MODELS": "crate_capture.worker.fakes:clicks",
        }
        env.pop("CRATE_FAULT", None)
        if fault:
            env["CRATE_FAULT"] = fault
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "crate_capture.cli", "serve"],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=open(self.home / "stderr.log", "ab"),  # noqa: SIM115
        )
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            try:
                if httpx.get(self.base + "/v1/health", timeout=0.5).status_code == 200:
                    return
            except httpx.TransportError:
                time.sleep(0.05)
        raise AssertionError("service did not start: " + (self.home / "stderr.log").read_text()[-2000:])

    def wait_dead(self, timeout: float = 10) -> int:
        assert self.proc is not None
        return self.proc.wait(timeout=timeout)

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()

    def get(self, path, **kw):
        return httpx.get(self.base + path, timeout=10, **kw)

    def post(self, path, **kw):
        return httpx.post(self.base + path, timeout=30, **kw)

    def upload(self, meta, audio):
        return self.post(
            "/v1/captures",
            files={
                "meta": (None, json.dumps(meta), "application/json"),
                "audio": ("b.wav", audio, "audio/wav"),
            },
        )

    def wait_state(self, cid, state, timeout=10):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            r = self.get(f"/v1/captures/{cid}")
            if r.status_code == 200 and r.json()["state"] == state:
                return r.json()
            time.sleep(0.05)
        raise AssertionError(f"{cid} not {state}: {r.text}")

    def poll(self, instance, after=0, timeout=0):
        r = self.get(
            "/v1/events",
            params={"role": "inserter", "instance": instance, "after": after, "timeout": timeout},
        )
        return r.json()

    def logs(self) -> list[dict]:
        p = self.home / "Library/Logs/crate-capture/service.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


@contextmanager
def service(tmp_path):
    svc = Service(tmp_path, free_port())
    try:
        yield svc
    finally:
        svc.stop()


def _big():
    audio = wav(frames=48000 * 10)  # 2.9 MB: past the 1 MB mid-upload fault point
    return audio, meta_for(audio, frames=48000 * 10)


def _rows(home: Path) -> int:
    import sqlite3

    con = sqlite3.connect(home / "Library/Application Support/crate-capture/state.sqlite")
    try:
        return con.execute("SELECT count(*) FROM captures").fetchone()[0]
    finally:
        con.close()


def test_a01_binds_loopback_only(tmp_path):
    with service(tmp_path) as svc:
        svc.start()
        assert svc.get("/v1/health").json()["pipeline"] == "real"
        out = subprocess.run(
            ["lsof", "-nP", "-a", "-p", str(svc.proc.pid), "-iTCP", "-sTCP:LISTEN"],
            capture_output=True,
            text=True,
        )
        if out.returncode == 0:
            assert f"127.0.0.1:{svc.port}" in out.stdout and "*:" not in out.stdout
        assert (tmp_path / "Library/Application Support/crate-capture/state.sqlite").exists()
        assert (tmp_path / "Music/crate-capture/library/.tmp").is_dir()


def test_c01_kill_mid_upload_no_row_tmp_swept(tmp_path):
    audio, meta = _big()
    with service(tmp_path) as svc:
        svc.start(fault="upload_mid")
        with pytest.raises(httpx.TransportError):
            svc.upload(meta, audio)
        assert svc.wait_dead() == -signal.SIGKILL
        tmp = tmp_path / "Music/crate-capture/library/.tmp"
        assert len(list(tmp.iterdir())) == 1  # the partial upload is left behind by the crash
        assert _rows(tmp_path) == 0
        svc.start()
        assert list(tmp.iterdir()) == []
        assert any(x.get("msg") == "swept partial uploads" and x["count"] == 1 for x in svc.logs())
        assert svc.get(f"/v1/captures/{meta['capture_id']}").status_code == 404
        assert svc.upload(meta, audio).status_code == 202


def test_c03_kill_between_rename_and_commit_retry_succeeds(tmp_path):
    audio, meta = _big()
    with service(tmp_path) as svc:
        svc.start(fault="after_rename")
        with pytest.raises(httpx.TransportError):
            svc.upload(meta, audio)
        svc.wait_dead()
        assert _rows(tmp_path) == 0
        svc.start()
        r = svc.upload(meta, audio)
        assert r.status_code == 202, r.text
        svc.wait_state(meta["capture_id"], "delivering")


def test_c04_kill_after_commit_retry_is_duplicate(tmp_path):
    audio, meta = _big()
    with service(tmp_path) as svc:
        svc.start(fault="after_commit")
        with pytest.raises(httpx.TransportError):
            svc.upload(meta, audio)
        svc.wait_dead()
        assert _rows(tmp_path) == 1
        svc.start()
        r = svc.upload(meta, audio)
        assert r.status_code == 200 and r.json()["duplicate"] is True
        svc.wait_state(meta["capture_id"], "delivering")
        evs = svc.poll(str(uuid.uuid4()))["events"]
        assert [e["capture_id"] for e in evs] == [meta["capture_id"]]


def test_c05_kill_while_analyzing_requeues_once(tmp_path):
    audio, meta = _big()
    with service(tmp_path) as svc:
        svc.start(fault="analyzing")  # F12 A13: was stub_analyzing
        # The pipeline picks the capture up as soon as it is committed, so the SIGKILL can land before the 202
        # reaches the client (PR #92: RemoteProtocolError). The capture was committed before the response, so
        # the extension's retry after the restart must get 200 duplicate, never a second capture.
        try:
            first = svc.upload(meta, audio).status_code
        except httpx.TransportError:
            first = None
        assert first in (202, None)
        svc.wait_dead()
        svc.start()
        if first is None:
            r = svc.upload(meta, audio)
            assert r.status_code == 200 and r.json()["duplicate"] is True, r.text
        body = svc.wait_state(meta["capture_id"], "delivering")
        assert body["attempts"] == 2
        assert len(svc.poll(str(uuid.uuid4()))["events"]) == 1


def test_e24_c07_kill_after_append_event_survives(tmp_path):
    audio, meta = _big()
    with service(tmp_path) as svc:
        svc.start(fault="after_event_append")
        dev = str(uuid.uuid4())
        assert svc.upload(meta, audio).status_code == 202
        svc.wait_dead()
        svc.start()
        [ev] = svc.poll(dev)["events"]
        assert ev["capture_id"] == meta["capture_id"]
        # device crash before ack + service restart: the same event again, then ack duplicate
        svc.stop()
        svc.start()
        [ev2] = svc.poll(dev)["events"]
        assert ev2 == ev
        r = svc.post(f"/v1/events/{ev['seq']}/ack", json={"instance": dev, "status": "duplicate"})
        assert r.status_code == 200
        assert svc.get(f"/v1/captures/{meta['capture_id']}").json()["state"] == "inserted"
        assert svc.poll(str(uuid.uuid4()))["events"] == []  # T16 across a restart


def test_c08_sigterm_while_polling(tmp_path):
    with service(tmp_path) as svc:
        svc.start()
        import threading

        res = {}

        def poll():
            try:
                res["r"] = svc.poll(str(uuid.uuid4()), timeout=20)
            except httpx.TransportError as e:
                res["e"] = e

        t = threading.Thread(target=poll)
        t.start()
        time.sleep(0.3)
        t0 = time.monotonic()
        svc.stop()
        t.join(timeout=15)
        assert time.monotonic() - t0 < 3  # F6b: the parked poll is answered at once, not cancelled after 5 s
        assert svc.proc.returncode is not None
        assert res.get("r", {}).get("events") == [], res  # a clean empty 200, not a 500
