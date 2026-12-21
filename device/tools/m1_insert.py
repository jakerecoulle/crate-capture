"""M1 driver for the CrateCapture device (F2). stdlib only, Python >= 3.9.

  python3 device/tools/m1_insert.py build              write device/CrateCapture.amxd + copy lom.js next to it
  python3 device/tools/m1_insert.py ping   [--engine v8|js]
  python3 device/tools/m1_insert.py selftest [--engine v8|js] [--inline] [--out FILE]
  python3 device/tools/m1_insert.py exec REQUEST.json [--engine v8|js]

The device listens for OSC on UDP 127.0.0.1:47011 ("/lom <msg> args" goes to [v8 lom.js],
"/lomjs ..." to the legacy [js lom.js]) and sends "/lom/log <line>" and
"/lom/result <json>" to 127.0.0.1:47012.

selftest: makes the fixtures if missing, refreshes device/lom.js if it is stale (the
device reloads it, autowatch=1), sends "selftest" (the same message as the button;
--inline sends the manifest itself), prints the log and waits for "SELFTEST DONE".
Exit 0 only on "ALL PASS"; 1 on any FAIL; 2 if the device does not answer.
The device also writes device/selftest-results.log.

.amxd container (from Live 12's bundled "Max Audio Effect.amxd", see S2):
    b"ampf" u32le(4) b"aaaa"  b"meta" u32le(4) u32le(0)  b"ptch" u32le(len) <patcher JSON>"\\n\\0"
Never add a "project" block to the patcher: a hand-written one crashed Live (S2).
"""

import argparse
import json
import shutil
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path

DEVICE = Path(__file__).resolve().parent.parent
LOM_SRC = DEVICE / "src" / "live" / "lom.js"
LOM_COPY = DEVICE / "lom.js"          # S2 proved a script next to the .amxd loads (git-ignored copy)
AMXD = DEVICE / "CrateCapture.amxd"
FIXTURES = DEVICE / "fixtures"
UDP_IN, UDP_OUT = 47011, 47012


# ------------------------------------------------------------------ OSC
def _pad(b):
    return b + b"\x00" * (4 - len(b) % 4)


def osc_encode(addr, *args):
    tags, data = ",", b""
    for a in args:
        if isinstance(a, float):
            tags += "f"
            data += struct.pack(">f", a)
        elif isinstance(a, int):
            tags += "i"
            data += struct.pack(">i", a)
        else:
            tags += "s"
            data += _pad(str(a).encode("utf-8"))
    return _pad(addr.encode()) + _pad(tags.encode()) + data


def osc_decode(pkt):
    def rd_str(i):
        j = pkt.index(b"\x00", i)
        return pkt[i:j].decode("utf-8", "replace"), (j + 4) & ~3

    addr, i = rd_str(0)
    if i >= len(pkt):
        return addr, []
    tags, i = rd_str(i)
    out = []
    for t in tags[1:]:
        if t == "s":
            s, i = rd_str(i)
            out.append(s)
        elif t == "i":
            out.append(struct.unpack(">i", pkt[i:i + 4])[0])
            i += 4
        elif t == "f":
            out.append(struct.unpack(">f", pkt[i:i + 4])[0])
            i += 4
    return addr, out


# ------------------------------------------------------------------ device patch
def box(id_, maxclass, rect, text=None, ins=1, outs=0, outtypes=None, pres=None, **extra):
    b = {"id": id_, "maxclass": maxclass, "numinlets": ins, "numoutlets": outs, "patching_rect": rect}
    if outs:
        b["outlettype"] = outtypes or [""] * outs
    if text is not None:
        b["text"] = text
    if pres:
        b["presentation"] = 1
        b["presentation_rect"] = pres
    b.update(extra)
    return {"box": b}


def obj(id_, text, rect, ins, outs, outtypes=None, **kw):
    return box(id_, "newobj", rect, text, ins, outs, outtypes, **kw)


def line(src, so, dst, di):
    return {"patchline": {"source": [src, so], "destination": [dst, di]}}


def patcher():
    boxes = [
        obj("obj-in", "plugin~", [20, 20, 53, 22], 2, 2, ["signal", "signal"]),
        obj("obj-out", "plugout~", [20, 420, 53, 22], 2, 2, ["signal", "signal"]),
        obj("obj-dev", "live.thisdevice", [120, 20, 85, 22], 1, 3, ["bang", "int", "int"]),
        box("obj-msg-ready", "message", [120, 50, 70, 22], "loadready", 2, 1),
        obj("obj-udpin", "udpreceive %d" % UDP_IN, [260, 20, 110, 22], 1, 1),
        obj("obj-route", "route /lom /lomjs", [260, 50, 110, 22], 1, 3),
        box("obj-b-st", "button", [20, 90, 24, 24], None, 1, 1, ["bang"], pres=[8, 8, 24, 24], parameter_enable=0),
        box("obj-l-st", "comment", [48, 92, 120, 20], "Self-test", 1, 0, pres=[36, 10, 110, 20]),
        box("obj-m-st", "message", [20, 170, 60, 22], "selftest", 2, 1),
        box("obj-l-info", "comment", [20, 380, 320, 20],
            "CrateCapture (F2 dev): log -> Max console + selftest-results.log; OSC in %d out %d" % (UDP_IN, UDP_OUT),
            1, 0, pres=[8, 40, 280, 34], linecount=2),
        obj("obj-v8", "v8 lom.js v8", [20, 230, 110, 22], 1, 1),
        obj("obj-js", "js lom.js js", [200, 230, 110, 22], 1, 1),
        obj("obj-print", "print CrateCapture", [20, 310, 110, 22], 1, 0),
        obj("obj-udpout", "udpsend 127.0.0.1 %d" % UDP_OUT, [160, 310, 150, 22], 1, 0),
    ]
    lines = [
        line("obj-in", 0, "obj-out", 0),
        line("obj-in", 1, "obj-out", 1),
        line("obj-dev", 0, "obj-msg-ready", 0),
        line("obj-msg-ready", 0, "obj-v8", 0),
        line("obj-msg-ready", 0, "obj-js", 0),
        line("obj-udpin", 0, "obj-route", 0),
        line("obj-route", 0, "obj-v8", 0),
        line("obj-route", 1, "obj-js", 0),
        line("obj-b-st", 0, "obj-m-st", 0),
        line("obj-m-st", 0, "obj-v8", 0),
        line("obj-v8", 0, "obj-print", 0),
        line("obj-v8", 0, "obj-udpout", 0),
        line("obj-js", 0, "obj-print", 0),
        line("obj-js", 0, "obj-udpout", 0),
    ]
    return {
        "patcher": {
            "fileversion": 1,
            "appversion": {"major": 9, "minor": 1, "revision": 5, "architecture": "x64", "modernui": 1},
            "classnamespace": "box",
            "rect": [100.0, 100.0, 640.0, 480.0],
            "openrect": [0.0, 0.0, 300.0, 169.0],
            "openinpresentation": 1,
            "default_fontsize": 10.0,
            "default_fontface": 0,
            "default_fontname": "Arial Bold",
            "gridonopen": 1,
            "gridsize": [8.0, 8.0],
            "devicewidth": 300.0,
            "description": "crate-capture: inserts captures into Live (F2 op-executor + self-test)",
            "boxes": boxes,
            "lines": lines,
            "dependency_cache": [{"name": "lom.js", "bootpath": ".", "type": "TEXT", "implicit": 1}],
            "latency": 0,
            "autosave": 0,
        }
    }


def amxd_bytes(p, kind=b"aaaa"):
    body = json.dumps(p, indent="\t", ensure_ascii=False).encode("utf-8") + b"\n\x00"
    return (b"ampf" + struct.pack("<I", 4) + kind + b"meta" + struct.pack("<II", 4, 0)
            + b"ptch" + struct.pack("<I", len(body)) + body)


def read_amxd(data):
    assert data[:4] == b"ampf" and data[12:16] == b"meta" and data[24:28] == b"ptch", "not an amxd"
    n = struct.unpack("<I", data[28:32])[0]
    return json.loads(data[32:32 + n].rstrip(b"\x00").decode("utf-8"))


def refresh_lom_copy():
    """Copy src/live/lom.js next to the device if missing or stale. Returns True if copied."""
    if LOM_COPY.exists() and LOM_COPY.read_bytes() == LOM_SRC.read_bytes():
        return False
    shutil.copyfile(str(LOM_SRC), str(LOM_COPY))
    return True


def cmd_build(_a):
    p = patcher()
    data = amxd_bytes(p)
    AMXD.write_bytes(data)
    assert read_amxd(data) == p
    refresh_lom_copy()
    print("wrote %s (%d bytes) and %s" % (AMXD, len(data), LOM_COPY))
    return 0


# ------------------------------------------------------------------ talking to the device
PORTS = {"in": UDP_IN, "out": UDP_OUT}   # overridable with --port-in/--port-out (tests)


def listen():
    rx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    rx.bind(("127.0.0.1", PORTS["out"]))
    rx.settimeout(0.5)
    return rx


def send(engine, *args):
    addr = "/lom" if engine == "v8" else "/lomjs"
    socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(osc_encode(addr, *args), ("127.0.0.1", PORTS["in"]))


def pump(rx, timeout, out, stop):
    """Print device output until stop(addr, line) returns non-None or timeout. Returns that value."""
    t0, got = time.time(), False
    while time.time() - t0 < timeout:
        try:
            pkt, _ = rx.recvfrom(65536)
        except socket.timeout:
            continue
        addr, vals = osc_decode(pkt)
        text = " ".join(str(v) for v in vals)
        line = text if addr == "/lom/log" else "%s %s" % (addr, text)
        print(line, flush=True)
        if out:
            out.write(line + "\n")
            out.flush()
        got = True
        r = stop(addr, text)
        if r is not None:
            return r
    return "silent" if not got else "timeout"


def selftest_verdict(addr, text):
    if addr == "/lom/log" and "SELFTEST DONE" in text:
        return 0 if "ALL PASS" in text else 1
    return None


def cmd_selftest(a):
    if not (FIXTURES / "manifest.json").exists() or not list(FIXTURES.glob("*.wav")):
        subprocess.check_call([sys.executable, str(FIXTURES / "make_fixtures.py")])
    if refresh_lom_copy():
        print("refreshed %s; waiting 2 s for the device to reload it" % LOM_COPY)
        time.sleep(2.0)
    rx = listen()
    if a.inline:
        manifest = json.loads((FIXTURES / "manifest.json").read_text(encoding="utf-8"))
        send(a.engine, "selftest_with", json.dumps(manifest, separators=(",", ":"), ensure_ascii=False))
    else:
        send(a.engine, "selftest")
    out = open(a.out, "a", encoding="utf-8") if a.out else None
    r = pump(rx, a.timeout, out, selftest_verdict)
    if r in ("silent", "timeout"):
        print("no SELFTEST DONE from the device (%s). Is CrateCapture.amxd loaded in Live?" % r, file=sys.stderr)
        return 2
    print("selftest %s; device log: %s" % ("ALL PASS" if r == 0 else "FAILED", DEVICE / "selftest-results.log"))
    return r


def cmd_ping(a):
    rx = listen()
    send(a.engine, "ping")
    r = pump(rx, a.timeout, None, lambda addr, text: 0 if "pong" in text else None)
    if r != 0:
        print("no reply from the device", file=sys.stderr)
        return 2
    return 0


def cmd_exec(a):
    req = json.loads(Path(a.args[0]).read_text(encoding="utf-8"))
    rx = listen()
    send(a.engine, "exec", json.dumps(req, separators=(",", ":"), ensure_ascii=False))

    def stop(addr, text):
        if addr == "/lom/result":
            res = json.loads(text)
            return 0 if res.get("status") in ("inserted", "duplicate", "applied") else 1
        return None

    r = pump(rx, a.timeout, None, stop)
    return 2 if r in ("silent", "timeout") else r


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=["build", "ping", "selftest", "exec"])
    ap.add_argument("args", nargs="*")
    ap.add_argument("--engine", default="v8", choices=["v8", "js"])
    ap.add_argument("--inline", action="store_true", help="selftest: send the manifest over OSC instead of the button path")
    ap.add_argument("--timeout", type=float, default=60.0)
    ap.add_argument("--out", default=None)
    ap.add_argument("--port-in", type=int, default=UDP_IN, help="device udpreceive port")
    ap.add_argument("--port-out", type=int, default=UDP_OUT, help="port the device sends its log to")
    a = ap.parse_args(argv)
    PORTS["in"], PORTS["out"] = a.port_in, a.port_out
    return {"build": cmd_build, "ping": cmd_ping, "selftest": cmd_selftest, "exec": cmd_exec}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
