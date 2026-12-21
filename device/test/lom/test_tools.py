"""python3 -m unittest discover -s device/test/lom -p 'test_*.py'   (stdlib only)

U50/U51 amxd container, U52 fixture determinism and onsets, U56 driver exit codes (fake device).
"""

import hashlib
import importlib.util
import json
import socket
import struct
import sys
import tempfile
import threading
import unittest
import wave
from pathlib import Path

DEVICE = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


m1 = load("m1_insert", DEVICE / "tools" / "m1_insert.py")
mf = load("make_fixtures", DEVICE / "fixtures" / "make_fixtures.py")


class AmxdTest(unittest.TestCase):
    def test_container_header_and_roundtrip(self):
        p = m1.patcher()
        data = m1.amxd_bytes(p)
        self.assertEqual(data[:4], b"ampf")
        self.assertEqual(data[8:12], b"aaaa")
        self.assertEqual(data[12:16], b"meta")
        self.assertEqual(data[24:28], b"ptch")
        self.assertEqual(struct.unpack("<I", data[28:32])[0], len(data) - 32)
        self.assertEqual(m1.read_amxd(data), p)

    def test_no_project_block(self):
        self.assertNotIn('"project"', m1.amxd_bytes(m1.patcher()).decode("utf-8", "replace"))

    def test_committed_amxd_matches_builder(self):
        self.assertEqual((DEVICE / "CrateCapture.amxd").read_bytes(), m1.amxd_bytes(m1.patcher()),
                         "run: python3 device/tools/m1_insert.py build")

    def test_patch_wiring(self):
        p = m1.patcher()["patcher"]
        texts = [b["box"].get("text") for b in p["boxes"]]
        self.assertIn("v8 lom.js v8", texts)
        self.assertIn("udpreceive 47011", texts)
        self.assertIn("udpsend 127.0.0.1 47012", texts)
        ids = {b["box"]["id"] for b in p["boxes"]}
        for ln in p["lines"]:
            self.assertIn(ln["patchline"]["source"][0], ids)
            self.assertIn(ln["patchline"]["destination"][0], ids)


class OscTest(unittest.TestCase):
    def test_roundtrip_utf8(self):
        pkt = m1.osc_encode("/lom", "exec", '{"n":"120 BPM \u00b7 C maj \u2013 x"}', 3, 1.5)
        addr, vals = m1.osc_decode(pkt)
        self.assertEqual(addr, "/lom")
        self.assertEqual(vals[:2], ["exec", '{"n":"120 BPM \u00b7 C maj \u2013 x"}'])
        self.assertEqual(vals[2], 3)
        self.assertAlmostEqual(vals[3], 1.5)


class FixtureTest(unittest.TestCase):
    def test_deterministic_and_onsets(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            ma = mf.build(Path(a))
            mf.build(Path(b))
            for f in ma["fixtures"]:
                ha = hashlib.sha256((Path(a) / f["file"]).read_bytes()).hexdigest()
                hb = hashlib.sha256((Path(b) / f["file"]).read_bytes()).hexdigest()
                self.assertEqual(ha, hb)
                with wave.open(str(Path(a) / f["file"])) as w:
                    self.assertEqual((w.getframerate(), w.getnchannels(), w.getsampwidth()), (44100, 2, 2))
                    frames = w.readframes(w.getnframes())
                n = len(frames) // 4
                first = next(i for i in range(n) if struct.unpack_from("<h", frames, i * 4)[0] != 0)
                # sin(0)=0, so the first non-zero sample is 1 after the onset: 0.25002 s etc.
                self.assertAlmostEqual(first / 44100.0, f["first_downbeat_s"] + 1 / 44100.0, delta=1e-4)
            self.assertAlmostEqual(ma["fixtures"][0]["duration_s"], 16.75, places=4)
            self.assertAlmostEqual(ma["fixtures"][1]["duration_s"], 21.64517, places=4)

    def test_committed_manifest_is_current(self):
        with tempfile.TemporaryDirectory() as a:
            m = mf.build(Path(a))
            committed = json.loads((DEVICE / "fixtures" / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(m, committed, "run: python3 device/fixtures/make_fixtures.py")


class DriverExitTest(unittest.TestCase):
    """A fake device on UDP 47011 answers the driver (U56)."""

    def fake_device(self, reply_lines):
        # free ports only: never talk to a real device (Live may hold 47011)
        rx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        rx.bind(("127.0.0.1", 0))
        rx.settimeout(5)
        self.port_in = rx.getsockname()[1]
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.bind(("127.0.0.1", 0))
        self.port_out = probe.getsockname()[1]
        probe.close()

        def run():
            try:
                rx.recvfrom(65536)
                tx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                for ln in reply_lines:
                    tx.sendto(m1.osc_encode("/lom/log", ln), ("127.0.0.1", self.port_out))
            finally:
                rx.close()

        t = threading.Thread(target=run)
        t.start()
        return t

    def drive(self, lines, timeout=3.0):
        t = self.fake_device(lines)
        try:
            return m1.main(["selftest", "--timeout", str(timeout), "--port-in", str(self.port_in),
                            "--port-out", str(self.port_out)])
        finally:
            t.join()

    def test_all_pass_exits_0(self):
        self.assertEqual(self.drive(["[v8] SELFTEST PASS x", "[v8] SELFTEST DONE pass=1 fail=0 ALL PASS"]), 0)

    def test_fail_exits_1(self):
        self.assertEqual(self.drive(["[v8] SELFTEST FAIL x", "[v8] SELFTEST DONE pass=0 fail=1 SOME FAILED"]), 1)

    def test_silent_device_exits_2(self):
        self.assertEqual(self.drive([], timeout=1.0), 2)


if __name__ == "__main__":
    sys.exit(unittest.main())
