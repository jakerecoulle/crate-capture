"""v2 device builder (B4). stdlib only, Python >= 3.9.

  python3 device/tools/device_patcher.py check     build in memory, assert the invariants (node tests run this)
  python3 device/tools/device_patcher.py build     write device/CrateCapture.amxd and copy src/live/lom.js to device/lom.js

The .amxd sits in device/ next to node_main.mjs, lom.js and src/node/, so it holds no absolute path. Both
files are committed ("frozen"): a clone works without a build step (D11). Never writes outside device/.
Wiring:
  live.thisdevice -> loadready -> [v8 lom.js v8]
  [node.script node_main.mjs] out 0 -> route exec abort ui
     exec -> prepend exec -> lom.js ; abort -> prepend abort -> lom.js ;  ui -> route status activity waiting phone -> prepend set -> text boxes
  lom.js out 0 (/lom/result, /lom/log) -> node.script ; "Drop in" button -> drop_in -> node.script
  "Pair a phone" button -> pair -> node.script (Node opens http://127.0.0.1:47823/pair with `open`)
  "Report a problem" button -> report -> node.script (Node opens http://127.0.0.1:47823/report with `open`)
"""

import re
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import amxd  # noqa: E402

DEVICE = HERE.parent
LOM_SRC = DEVICE / "src" / "live" / "lom.js"
LOM_COPY = DEVICE / "lom.js"
UI_MJS = DEVICE / "src" / "node" / "ui.mjs"
DEV_MJS = DEVICE / "src" / "node" / "device.mjs"
OUT = DEVICE / "CrateCapture.amxd"
WIDGETS = ["status", "activity", "waiting", "phone"]
RECTS = {"status": [8, 24, 420, 18], "activity": [8, 46, 420, 34], "waiting": [8, 86, 300, 18], "phone": [8, 108, 300, 18]}


def patcher():
    box, obj, line = amxd.box, amxd.obj, amxd.line
    boxes = [
        obj("in", "plugin~", [20, 20, 53, 22], 2, 2, ["signal", "signal"]),
        obj("out", "plugout~", [20, 500, 53, 22], 2, 2, ["signal", "signal"]),
        obj("dev", "live.thisdevice", [120, 20, 85, 22], 1, 3, ["bang", "int", "int"]),
        box("ready", "message", [120, 50, 70, 22], "loadready", 2, 1),
        obj("lom", "v8 lom.js v8", [120, 120, 90, 22], 1, 1),
        obj("node", "node.script node_main.mjs @autostart 1 @watch 0", [120, 180, 300, 22], 1, 2),
        obj("node-route", "route exec abort ui", [120, 210, 130, 22], 1, 4),
        obj("pre-exec", "prepend exec", [120, 240, 80, 22], 1, 1),
        obj("pre-abort", "prepend abort", [120, 270, 80, 22], 1, 1),
        obj("ui-route", "route " + " ".join(WIDGETS), [240, 240, 220, 22], 1, len(WIDGETS) + 1),
        obj("print", "print CrateCapture", [480, 240, 110, 22], 1, 0),
        box("title", "comment", [300, 20, 200, 20], "Crate Capture", 1, 0, pres=[8, 2, 200, 20], fontsize=13.0),
        box("b-dropin", "textbutton", [20, 300, 80, 20], "Drop in", 1, 3, ["", "", "int"], pres=[316, 86, 70, 18]),
        box("m-dropin", "message", [110, 300, 60, 22], "drop_in", 2, 1),
        box("b-pair", "textbutton", [20, 340, 90, 20], "Pair a phone", 1, 3, ["", "", "int"], pres=[316, 108, 100, 18]),
        box("m-pair", "message", [120, 340, 40, 22], "pair", 2, 1),
        box("b-report", "textbutton", [20, 380, 110, 20], "Report a problem", 1, 3, ["", "", "int"], pres=[316, 130, 110, 18]),
        box("m-report", "message", [140, 380, 50, 22], "report", 2, 1),
    ]
    lines = [
        line("in", 0, "out", 0), line("in", 1, "out", 1),
        line("dev", 0, "ready", 0), line("ready", 0, "lom", 0),
        line("lom", 0, "node", 0),
        line("node", 0, "node-route", 0), line("node-route", 0, "pre-exec", 0), line("pre-exec", 0, "lom", 0),
        line("node-route", 1, "pre-abort", 0), line("pre-abort", 0, "lom", 0),
        line("node-route", 2, "ui-route", 0), line("node-route", 3, "print", 0),
        line("b-dropin", 0, "m-dropin", 0), line("m-dropin", 0, "node", 0),
        line("b-pair", 0, "m-pair", 0), line("m-pair", 0, "node", 0),
        line("b-report", 0, "m-report", 0), line("m-report", 0, "node", 0),
    ]
    for i, w in enumerate(WIDGETS):
        x = 240 + i * 90
        boxes.append(obj("set-" + w, "prepend set", [x, 280, 70, 22], 1, 1))
        boxes.append(box("w-" + w, "textedit", [x, 320, 200, 40], None, 1, 4, ["", "int", "", ""],
                         pres=RECTS[w], readonly=1, fontsize=11.0))
        lines += [line("ui-route", i, "set-" + w, 0), line("set-" + w, 0, "w-" + w, 0)]
    return amxd.base_patcher(boxes, lines, 440.0, "crate-capture v2: drops audio from Chrome into Live (127.0.0.1:47823)", ["lom.js"])


def check(p):
    errs = []
    if "project" in set(amxd.keys(p)):
        errs.append('a "project" key is present (crashed Live in S2)')
    boxes = {b["box"]["id"]: b["box"] for b in p["patcher"]["boxes"]}
    if len(boxes) != len(p["patcher"]["boxes"]):
        errs.append("duplicate box ids")
    for b in boxes.values():
        if re.search(r"(^|\s)/(Users|home|private|tmp|Volumes)/", b.get("text") or ""):
            errs.append("absolute path in %s" % b["id"])
    for ln in p["patcher"]["lines"]:
        (s, so), (d, di) = ln["patchline"]["source"], ln["patchline"]["destination"]
        if s not in boxes or d not in boxes:
            errs.append("line %s -> %s: missing box" % (s, d))
            continue
        if so >= boxes[s]["numoutlets"] or di >= boxes[d]["numinlets"]:
            errs.append("line %s:%d -> %s:%d out of range" % (s, so, d, di))
    ui = UI_MJS.read_text(encoding="utf-8")
    m = re.search(r"export const WIDGETS = \[([^\]]*)\]", ui)
    if not m or [w.strip().strip('"') for w in m.group(1).split(",")] != WIDGETS:
        errs.append("ui.mjs WIDGETS differ from the patcher's %s" % WIDGETS)
    dev = DEV_MJS.read_text(encoding="utf-8")
    for h in ("/lom/result", "drop_in", "pair", "report"):
        if 'addHandler("%s"' % h not in dev:
            errs.append("device.mjs has no handler for %s" % h)
    lomjs = LOM_SRC.read_text(encoding="utf-8")
    for h in ("exec", "abort", "loadready"):
        if not re.search(r"^function %s\(" % h, lomjs, re.M):
            errs.append("lom.js has no %s()" % h)
    for o in ("exec", "abort", "ui"):
        if 'Max.outlet("%s"' % o not in dev:
            errs.append("device.mjs never sends %s (the patcher routes it)" % o)
    if amxd.read_amxd(amxd.amxd_bytes(p)) != p:
        errs.append("amxd round trip differs")
    return errs


def build():
    p = patcher()
    errs = check(p)
    if errs:
        print("\n".join(errs), file=sys.stderr)
        return 1
    OUT.write_bytes(amxd.amxd_bytes(p))
    shutil.copyfile(str(LOM_SRC), str(LOM_COPY))
    print("wrote %s and %s" % (OUT, LOM_COPY))
    return 0


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    cmd = args[0] if args else "check"
    if cmd == "check":
        errs = check(patcher())
        print("\n".join(errs) if errs else "device patcher OK")
        return 1 if errs else 0
    if cmd == "build":
        return build()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
