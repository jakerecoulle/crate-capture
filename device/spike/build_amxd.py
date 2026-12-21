"""Build S2Spike.amxd (Max for Live audio effect) and S2Spike.maxpat from code.

Run:  python3 device/spike/build_amxd.py        (stdlib only)

.amxd container (reverse-engineered from Live 12's bundled "Max Audio Effect.amxd"):
    b"ampf" u32le(4) b"aaaa"            # device type: aaaa audio fx, mmmm midi fx, iiii instrument
    b"meta" u32le(4) u32le(0)
    b"ptch" u32le(len(json))  json      # patcher JSON, utf-8, terminated by "\n\0"
The device is unfrozen: insert.js is loaded from the same folder as the .amxd.
"""

import json
import struct
from pathlib import Path

HERE = Path(__file__).parent
UDP_IN, UDP_OUT = 47011, 47012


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
        # audio passthrough
        obj("obj-in", "plugin~", [20, 20, 53, 22], 2, 2, ["signal", "signal"]),
        obj("obj-out", "plugout~", [20, 400, 53, 22], 2, 2, ["signal", "signal"]),
        # load: set log file + ping both engines once the Live API is ready
        obj("obj-dev", "live.thisdevice", [120, 20, 85, 22], 1, 3, ["bang", "int", "int"]),
        box("obj-msg-ready", "message", [120, 50, 70, 22], "loadready", 2, 1),
        # remote control from bench driver (s2.py)
        obj("obj-udpin", f"udpreceive {UDP_IN}", [260, 20, 110, 22], 1, 1),
        obj("obj-route", "route /v8 /js", [260, 50, 90, 22], 1, 3),
        # buttons
        box("obj-b-v8", "button", [20, 90, 24, 24], None, 1, 1, ["bang"], pres=[8, 8, 24, 24], parameter_enable=0),
        box("obj-l-v8", "comment", [48, 92, 120, 20], "Self-test (v8)", 1, 0, pres=[36, 10, 110, 20]),
        box("obj-b-js", "button", [20, 130, 24, 24], None, 1, 1, ["bang"], pres=[8, 40, 24, 24], parameter_enable=0),
        box("obj-l-js", "comment", [48, 132, 120, 20], "Self-test (legacy js)", 1, 0, pres=[36, 42, 130, 20]),
        box("obj-l-info", "comment", [20, 360, 300, 20],
            f"S2 spike: results -> Max console + s2-results.log ; UDP in {UDP_IN} out {UDP_OUT}", 1, 0,
            pres=[8, 72, 280, 34], linecount=2),
        box("obj-m-st-v8", "message", [20, 170, 60, 22], "selftest", 2, 1),
        box("obj-m-st-js", "message", [100, 170, 60, 22], "selftest", 2, 1),
        # the two engines, same script
        obj("obj-v8", "v8 insert.js v8", [20, 230, 110, 22], 1, 1),
        obj("obj-js", "js insert.js js", [200, 230, 110, 22], 1, 1),
        # outputs
        obj("obj-print", "print S2", [20, 300, 60, 22], 1, 0),
        obj("obj-udpout", f"udpsend 127.0.0.1 {UDP_OUT}", [120, 300, 150, 22], 1, 0),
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
        line("obj-b-v8", 0, "obj-m-st-v8", 0),
        line("obj-b-js", 0, "obj-m-st-js", 0),
        line("obj-m-st-v8", 0, "obj-v8", 0),
        line("obj-m-st-js", 0, "obj-js", 0),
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
            "description": "crate-capture spike S2: Live insert + warp probe",
            "boxes": boxes,
            "lines": lines,
            "dependency_cache": [{"name": "insert.js", "bootpath": ".", "type": "TEXT", "implicit": 1}],
            "latency": 0,
            "project": {
                "version": 1,
                "contents": {"patchers": {}},
                "amxdtype": 1633771873,  # 'aaaa'
                "readonly": 0,
                "devpathtype": 0,
                "devpath": ".",
                "sortmode": 0,
                "viewmode": 0,
            },
            "autosave": 0,
        }
    }


def amxd_bytes(p: dict, kind: bytes = b"aaaa") -> bytes:
    body = json.dumps(p, indent="\t", ensure_ascii=False).encode("utf-8") + b"\n\x00"
    return (b"ampf" + struct.pack("<I", 4) + kind + b"meta" + struct.pack("<II", 4, 0)
            + b"ptch" + struct.pack("<I", len(body)) + body)


def read_amxd(data: bytes) -> dict:
    assert data[:4] == b"ampf" and data[12:16] == b"meta" and data[24:28] == b"ptch", "not an amxd"
    n = struct.unpack("<I", data[28:32])[0]
    return json.loads(data[32 : 32 + n].rstrip(b"\x00").decode("utf-8"))


def main() -> None:
    p = patcher()
    data = amxd_bytes(p)
    (HERE / "S2Spike.amxd").write_bytes(data)
    (HERE / "S2Spike.maxpat").write_text(json.dumps(p, indent="\t", ensure_ascii=False) + "\n")
    assert read_amxd(data) == p
    print(f"wrote {HERE / 'S2Spike.amxd'} ({len(data)} bytes) and S2Spike.maxpat")


if __name__ == "__main__":
    main()
