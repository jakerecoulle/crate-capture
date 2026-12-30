"""EngineLink + Core tests, and one end-to-end run: the real Node engine (device/surface_main.mjs) driving the
Python executor on the fake Live over the real socket, with a WAV POSTed to the real HTTP server.
Ports 47903-47911 only. No sound."""

import json
import math
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from CrateCapture.core import Core, RESTART_DELAYS_MS  # noqa: E402
from CrateCapture.engine import EngineLink, app_resources_from, find_node, NODE_REL  # noqa: E402
from tests.fake_live import FakeSong, FakeView  # noqa: E402

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
ENTRY = os.path.join(REPO, "device", "surface_main.mjs")
TICK_S = float(os.environ.get("CRATE_E2E_TICK_MS", "10")) / 1000   # Live ticks about every 100 ms


class FakeProc(object):
    pid = 4242

    def __init__(self):
        self.code = None
        self.terminated = False

    def poll(self):
        return self.code

    def terminate(self):
        self.terminated = True
        self.code = -15


def connect(port, hello):
    s = socket.create_connection(("127.0.0.1", port))
    if hello is not None:
        s.sendall((json.dumps(hello) + "\n").encode())
    return s


def recv_line(s, timeout=2.0):
    s.settimeout(timeout)
    buf = b""
    while b"\n" not in buf:
        buf += s.recv(4096)
    return json.loads(buf.split(b"\n", 1)[0])


class PathTests(unittest.TestCase):
    def test_app_resources_and_node_from_module_path(self):
        mod = "/Applications/Live.app/Contents/App-Resources/MIDI Remote Scripts/_Framework/__init__.pyc"
        ar = app_resources_from(mod)
        self.assertEqual(ar, "/Applications/Live.app/Contents/App-Resources")
        want = os.path.join(ar, NODE_REL)
        self.assertEqual(find_node(ar, exists=lambda p: p == want), want)
        self.assertEqual(find_node(ar, "/opt/node", exists=lambda p: True), "/opt/node")
        self.assertIsNone(find_node(ar, exists=lambda p: False))
        self.assertIsNone(app_resources_from("/somewhere/else/x.py"))


class LinkTests(unittest.TestCase):
    def setUp(self):
        self.msgs = []
        self.procs = []

        def popen(args, **kw):
            self.args, self.kw = args, kw
            p = FakeProc()
            self.procs.append(p)
            return p
        self.link = EngineLink("/node", "/e/surface_main.mjs", self.msgs.append, popen=popen, listen_port=47903, env={})

    def tearDown(self):
        self.link.stop()

    def test_hello_token_then_messages(self):
        self.link.start()
        self.assertEqual(self.args[:4], ["/node", "/e/surface_main.mjs", "--surface", "47903"])
        self.assertNotIn(self.link.token, " ".join(self.args))   # the token is not on argv
        self.assertEqual(self.kw["env"]["CRATE_SURFACE_TOKEN"], self.link.token)
        c = connect(47903, {"t": "hello", "token": self.link.token, "node": "v22.18.0"})
        c.sendall(b'{"t":"exec","req":{"id":"a"}}\n{"t":"abo')
        time.sleep(0.05)
        self.link.poll()
        self.assertTrue(self.link.authed)
        self.assertEqual(self.msgs, [{"t": "exec", "req": {"id": "a"}}])
        c.sendall(b'rt","id":"a"}\n')
        time.sleep(0.05)
        self.link.poll()
        self.assertEqual(self.msgs[-1], {"t": "abort", "id": "a"})
        self.assertTrue(self.link.send({"t": "result", "res": {"id": "a"}}))
        self.assertEqual(recv_line(c), {"t": "result", "res": {"id": "a"}})
        c.close()

    def test_wrong_token_is_dropped_and_the_engine_can_still_connect(self):
        self.link.start()
        bad = connect(47903, {"t": "hello", "token": "nope"})
        bad.sendall(b'{"t":"exec","req":{"id":"evil"}}\n')
        time.sleep(0.05)
        self.link.poll()
        self.assertFalse(self.link.authed)
        self.assertEqual(self.msgs, [])
        good = connect(47903, {"t": "hello", "token": self.link.token})
        time.sleep(0.05)
        self.link.poll()
        self.assertTrue(self.link.authed)
        bad.close()
        good.close()

    def test_silent_connection_is_dropped(self):
        self.link.start()
        quiet = connect(47903, None)
        time.sleep(0.05)
        for _ in range(60):
            self.link.poll()
        self.assertIsNone(self.link.conn)
        quiet.close()

    def test_stop_terminates_child(self):
        self.link.start()
        self.link.stop()
        self.assertTrue(self.procs[0].terminated)
        self.assertFalse(self.link.send({"t": "x"}))


class FakeLink(object):
    def __init__(self, on_message, fail_start=False):
        self.on_message = on_message
        self.sent = []
        self.authed = True
        self.code = None
        self.stopped = False
        self.fail_start = fail_start

    def start(self):
        if self.fail_start:
            raise OSError("no node")

    def poll(self):
        return 0

    def send(self, m):
        self.sent.append(m)
        return True

    def alive(self):
        return self.code is None

    def exit_code(self):
        return self.code

    def stop(self):
        self.stopped = True


class CoreTests(unittest.TestCase):
    def setUp(self):
        self.t = 0
        self.links = []
        self.shown = []
        self.song = FakeSong()

        def make(on_msg):
            l = FakeLink(on_msg)
            self.links.append(l)
            return l
        self.core = Core(self.song, FakeView(), make, show=self.shown.append, clock=lambda: self.t)
        self.core.start()

    def tick(self, ms=100, n=1):
        for _ in range(n):
            self.t += ms
            self.core.tick()

    def test_exec_round_trip_runs_on_the_tick(self):
        l = self.links[0]
        l.on_message({"t": "exec", "req": {"id": "s", "mode": "status", "ops": [["song_status"]]}})
        self.assertEqual(l.sent, [])   # never inside the socket read: queued for the tick
        self.tick()
        self.assertEqual(l.sent[0]["t"], "result")
        self.assertEqual(l.sent[0]["res"]["status"], "ok")

    def test_insert_over_the_core(self):
        l = self.links[0]
        p = "/x/drops/2026-12/0190a1b2-c3d4-7e5f-8a9b-000000000001/a.wav"
        l.on_message({"t": "exec", "req": {"id": "i", "ops": [["create_audio_track"], ["create_arrangement_clip", "$track", 4, p],
                                                              ["set_unwarped", "$clip"], ["readback", {}]]}})
        self.tick(n=3)
        self.assertEqual(l.sent[0]["res"]["status"], "ok")
        self.assertEqual(len(self.song.tracks), 3)

    def test_restart_with_backoff_then_give_up(self):
        for i, d in enumerate(RESTART_DELAYS_MS):
            self.links[-1].code = 1
            self.tick()
            self.assertEqual(len(self.links), i + 1)
            self.tick(ms=d)
            self.assertEqual(len(self.links), i + 2)
        self.links[-1].code = 1
        self.tick()
        self.tick(ms=10 ** 7)
        self.assertEqual(len(self.links), len(RESTART_DELAYS_MS) + 1)
        self.assertIn("Re-select", self.shown[-1])

    def test_listening_resets_restarts_and_port_in_use_is_shown(self):
        self.links[0].on_message({"t": "listening", "port": 47823})
        self.assertIn("ready", self.shown[-1])
        self.links[0].on_message({"t": "error", "code": "PORT_IN_USE", "message": "x"})
        self.assertIn("port in use", self.shown[-1])
        self.assertTrue(self.links[0].stopped)   # e.g. our previous engine still closing: retry
        self.tick(ms=RESTART_DELAYS_MS[0])
        self.assertEqual(len(self.links), 2)

    def test_close_stops_the_link(self):
        self.core.close()
        self.assertTrue(self.links[0].stopped)
        self.core.tick()
        self.assertEqual(len(self.links), 1)


def node_ok():
    node = os.environ.get("CRATE_E2E_NODE") or shutil.which("node")   # bench: Live's bundled node
    if not node:
        return None
    v = subprocess.run([node, "--version"], capture_output=True, text=True).stdout.strip().lstrip("v").split(".")
    return node if (int(v[0]), int(v[1])) >= (22, 12) else None


def wav_tone(seconds=2.0, rate=48000, dbfs=-20.0, pad=0.5):
    """Stereo 16-bit WAV: pad s of silence, a sine, pad s of silence (written to disk, never played)."""
    amp = 32767 * 10 ** (dbfs / 20)
    frames = bytearray()
    n_pad, n = int(pad * rate), int(seconds * rate)
    for i in range(n_pad * 2 + n):
        v = int(amp * math.sin(2 * math.pi * 440 * (i - n_pad) / rate)) if n_pad <= i < n_pad + n else 0
        frames += struct.pack("<hh", v, v)
    hdr = struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(frames), b"WAVE", b"fmt ", 16, 1, 2, rate, rate * 4, 4, 16,
                      b"data", len(frames))
    return hdr + bytes(frames)


@unittest.skipUnless(node_ok(), "needs node >= 22.12")
class EndToEndTests(unittest.TestCase):
    """Real Node engine + real socket + Python executor on the fake Live."""

    def test_drop_lands_on_a_new_track_unwarped(self):
        tmp = tempfile.mkdtemp(prefix="crate-surface-e2e-")
        song = FakeSong()
        song.current_song_time = 32.0
        links = []

        def make(on_msg):
            l = EngineLink(node_ok(), ENTRY, on_msg, listen_port=47904, extra_args=[
                "--port", "47900", "--root", os.path.join(tmp, "root"), "--config-dir", os.path.join(tmp, "cfg"),
                "--log-file", os.path.join(tmp, "surface.log"), "--no-relay"])
            links.append(l)
            return l
        core = Core(song, FakeView(), make)
        core.start()
        try:
            t_end = time.time() + 15
            while core.listening_port is None and time.time() < t_end:
                core.tick()
                time.sleep(0.01)
            self.assertEqual(core.listening_port, 47900, "engine did not start; see its log")
            out = {}

            def post():
                req = urllib.request.Request("http://127.0.0.1:47900/v2/drops", data=wav_tone(), method="POST", headers={
                    "Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "Content-Type": "audio/wav",
                    "X-Drop-Id": "0190a1b2-c3d4-7e5f-8a9b-00000000e2e1", "X-Drop-Name": "Surface%20test"})
                t0 = time.time()
                try:
                    with urllib.request.urlopen(req, timeout=20) as r:
                        out["code"], out["body"] = r.status, json.loads(r.read())
                except urllib.error.HTTPError as e:
                    out["code"], out["body"] = e.code, json.loads(e.read())
                out["ms"] = (time.time() - t0) * 1000
            th = threading.Thread(target=post)
            th.start()
            while th.is_alive():
                core.tick()   # Live's main thread: every Live call happens here
                time.sleep(TICK_S)
            self.assertEqual(out["code"], 200, out)
            b = out["body"]
            self.assertEqual(b["state"], "placed", b)
            self.assertEqual(b["track_number"], 3)
            self.assertEqual(b["beat_time"], 32.0)
            clip = song.tracks[2].arrangement_clips[0]
            self.assertEqual((clip.warping, clip.looping, clip.start_time), (False, False, 32.0))
            self.assertTrue(clip.file_path.endswith("Surface test.wav"))
            self.assertLess(out["ms"], 5000)
            sys.stderr.write("\n  e2e drop placed in %.0f ms (tick %.0f ms)\n" % (out["ms"], TICK_S * 1000))
            # closing the surface stops the engine
            proc = links[-1].proc
            core.close()
            proc.wait(timeout=5)
            self.assertIsNotNone(proc.poll())
        finally:
            core.close()
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
