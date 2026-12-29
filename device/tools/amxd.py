"""Max for Live patcher helpers shared by the device builders. stdlib only, Python >= 3.9.

.amxd container (from Live 12's bundled "Max Audio Effect.amxd", see S2):
    b"ampf" u32le(4) b"aaaa"  b"meta" u32le(4) u32le(0)  b"ptch" u32le(len) <patcher JSON>"\\n\\0"
Never add a "project" block to the patcher: a hand-written one crashed Live (S2).
"""

import json
import struct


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


def base_patcher(boxes, lines, devicewidth, description, scripts):
    """The patcher dict around boxes/lines (fields as the S2-proven device)."""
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
            "devicewidth": devicewidth,
            "description": description,
            "boxes": boxes,
            "lines": lines,
            "dependency_cache": [{"name": s, "bootpath": ".", "type": "TEXT", "implicit": 1} for s in scripts],
            "latency": 0,
            "autosave": 0,
        }
    }




def keys(o):
    if isinstance(o, dict):
        for k, v in o.items():
            yield k
            yield from keys(v)
    elif isinstance(o, list):
        for v in o:
            yield from keys(v)


def amxd_bytes(p, kind=b"aaaa"):
    body = json.dumps(p, indent="\t", ensure_ascii=False).encode("utf-8") + b"\n\x00"
    return (b"ampf" + struct.pack("<I", 4) + kind + b"meta" + struct.pack("<II", 4, 0)
            + b"ptch" + struct.pack("<I", len(body)) + body)


def read_amxd(data):
    assert data[:4] == b"ampf" and data[12:16] == b"meta" and data[24:28] == b"ptch", "not an amxd"
    n = struct.unpack("<I", data[28:32])[0]
    return json.loads(data[32:32 + n].rstrip(b"\x00").decode("utf-8"))


