"""Kill the service around the analysis child (test plan T30, T36, T37, T39, T44; invariant I1)."""

from __future__ import annotations

import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
import uuid
from pathlib import Path

import httpx
import pytest
from f12_helpers import capture, clicks

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX signals")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Service:
    def __init__(self, home: Path, args: dict | None = None):
        self.home, self.port = home, free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.args = args or {}
        self.proc: subprocess.Popen | None = None

    def start(self, fault: str | None = None) -> None:
        env = os.environ | {
            "HOME": str(self.home),
            "CRATE_CAPTURE_PORT": str(self.port),
            "CRATE_ANALYZER_MODELS": "crate_capture.worker.fakes:clicks",
            "CRATE_ANALYZER_ARGS": json.dumps(self.args),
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

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(timeout=12)
            except subprocess.TimeoutExpired:
                self.proc.kill()

    def get(self, path: str):
        return httpx.get(self.base + path, timeout=10)

    def upload(self, meta: dict, audio: bytes):
        files = {"meta": (None, json.dumps(meta), "application/json"), "audio": ("b.wav", audio, "audio/wav")}
        return httpx.post(self.base + "/v1/captures", files=files, timeout=30)

    def state(self, cid: str) -> dict:
        return self.get(f"/v1/captures/{cid}").json()

    def wait(self, cid: str, pred, timeout: float = 30) -> dict:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                body = self.state(cid)
                if pred(body):
                    return body
            except httpx.TransportError:
                pass
            time.sleep(0.05)
        raise AssertionError(f"{cid}: {self.state(cid)}")

    def child_pid(self, timeout: float = 20) -> int:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            detail = self.get("/v1/ready").json()["checks"]["models"]["detail"]
            m = re.search(r"child pid (\d+)", detail)
            if m:
                return int(m.group(1))
            time.sleep(0.1)
        raise AssertionError("no child")

    def inserts(self) -> list[dict]:
        r = httpx.get(
            self.base + "/v1/events",
            params={"role": "inserter", "instance": str(uuid.uuid4()), "after": 0, "timeout": 0},
            timeout=10,
        )
        return [e for e in r.json()["events"] if e["type"] == "capture.insert"]


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    out = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(out) and not out.startswith("Z")


def _cap():
    y, _ = clicks(40)
    return capture(y, (5.0, 35.0), tracks=[(0.0, "a")])


def test_t36_t37_kill9_service_mid_job_no_orphan_one_event(tmp_path):
    svc = Service(tmp_path, {"sleep_s": 3.0})
    try:
        svc.start()
        meta, audio = _cap()
        assert svc.upload(meta, audio).status_code == 202
        svc.wait(meta["capture_id"], lambda b: b["state"] == "analyzing")
        pid = svc.child_pid()
        svc.proc.kill()
        svc.proc.wait(5)
        t0 = time.monotonic()
        while alive(pid) and time.monotonic() - t0 < 5:
            time.sleep(0.1)
        assert not alive(pid), "orphan analysis child"
        svc.start()
        body = svc.wait(meta["capture_id"], lambda b: b["state"] == "delivering")
        assert body["attempts"] == 2
        new = svc.child_pid()
        assert new != pid and alive(new)
        assert [e["capture_id"] for e in svc.inserts()] == [meta["capture_id"]]
    finally:
        svc.stop()


def test_t39_three_crashes_mid_job_end_red(tmp_path):
    svc = Service(tmp_path)
    try:
        meta, audio = _cap()
        for i in range(3):
            svc.start(fault="analyzing")
            if i == 0:
                try:
                    svc.upload(meta, audio)
                except httpx.TransportError:
                    pass
            svc.proc.wait(10)
            assert svc.proc.returncode == -signal.SIGKILL
        svc.start()
        body = svc.wait(meta["capture_id"], lambda b: b["state"] == "delivering")
        assert body["attempts"] == 3 and body["level"] == "red"
        assert "ANALYSIS_FAILED" in body["result"]["system"]["reasons"]  # A5: loud, never silent
        assert len(svc.inserts()) == 1
    finally:
        svc.stop()


def test_t44_kill_after_result_before_commit(tmp_path):
    svc = Service(tmp_path)
    try:
        meta, audio = _cap()
        svc.start(fault="after_result")
        try:
            svc.upload(meta, audio)
        except httpx.TransportError:
            pass
        svc.proc.wait(20)
        svc.start()
        body = svc.wait(meta["capture_id"], lambda b: b["state"] == "delivering")
        assert body["attempts"] == 2 and body["level"] == "green"
        assert len(svc.inserts()) == 1
    finally:
        svc.stop()
