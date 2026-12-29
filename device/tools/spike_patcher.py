"""Spike device builder (#123). stdlib only, Python >= 3.9.

  python3 device/tools/spike_patcher.py check   build in memory, assert the invariants (node tests run this)
  python3 device/tools/spike_patcher.py build   write device/build/spike/CrateCaptureSpike.amxd + spike.js, spike_main.mjs,
                                                spike_node.mjs, wavio.mjs next to it

Writes only into device/build/spike/. The report goes to ~/Library/Application Support/CrateCapture/ (spike_node.mjs).
Reuses m1_insert.py for the box helpers and the .amxd container. No "project" key (it crashed Live in S2).
"""

import re
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import m1_insert as m1  # noqa: E402

DEVICE = HERE.parent
SRC_JS = DEVICE / "src" / "live" / "spike.js"
SRC_NODE = [DEVICE / "src" / "node" / "spike_node.mjs", DEVICE / "src" / "node" / "wavio.mjs"]
OUTDIR = DEVICE / "build" / "spike"
OUT = OUTDIR / "CrateCaptureSpike.amxd"
SHIM = 'import { startInMax } from "./spike_node.mjs";\nstartInMax();\n'

BUTTONS = [  # id, label, message to spike.js, presentation rect
    ("run", "Run spikes", "run", [8, 8, 90, 22]),
    ("cont", "Continue", "cont", [104, 8, 80, 22]),
    ("yes", "Yes", "answer 1", [190, 8, 44, 22]),
    ("no", "No", "answer 0", [240, 8, 44, 22]),
]


def patcher():
    box, obj, line = m1.box, m1.obj, m1.line
    boxes = [
        obj("in", "plugin~", [20, 20, 53, 22], 2, 2, ["signal", "signal"]),
        obj("out", "plugout~", [20, 400, 53, 22], 2, 2, ["signal", "signal"]),
        obj("dev", "live.thisdevice", [120, 20, 85, 22], 1, 3, ["bang", "int", "int"]),
        box("ready", "message", [120, 50, 70, 22], "loadready", 2, 1),
        obj("spike", "v8 spike.js", [120, 200, 90, 22], 1, 2),
        obj("node", "node.script spike_main.mjs @autostart 1 @watch 0", [120, 260, 300, 22], 1, 2),
        obj("node-route", "route fixtures", [120, 290, 100, 22], 1, 2),
        obj("pre-fix", "prepend fixtures", [120, 320, 100, 22], 1, 1),
        box("prompt", "textedit", [300, 200, 300, 60], None, 1, 4, ["", "int", "", ""],
            pres=[8, 36, 560, 64], readonly=1, fontsize=12.0),
        box("title", "comment", [300, 20, 300, 20], "CrateCapture spike (#123): new EMPTY set, never save", 1, 0,
            pres=[290, 10, 280, 20]),
        obj("print", "print CrateCaptureSpike", [400, 320, 140, 22], 1, 0),
    ]
    lines = [
        line("in", 0, "out", 0), line("in", 1, "out", 1),
        line("dev", 0, "ready", 0), line("ready", 0, "spike", 0),
        line("spike", 0, "node", 0), line("spike", 1, "prompt", 0),
        line("node", 0, "node-route", 0), line("node-route", 0, "pre-fix", 0), line("pre-fix", 0, "spike", 0),
        line("node-route", 1, "print", 0),
    ]
    for n, (bid, label, msg, pres) in enumerate(BUTTONS):
        y = 60 + n * 30
        boxes.append(box("b-" + bid, "textbutton", [220, y, 80, 20], label, 1, 3, ["", "", "int"], pres=pres))
        boxes.append(box("m-" + bid, "message", [310, y + 400, 80, 22], msg, 2, 1))
        lines += [line("b-" + bid, 0, "m-" + bid, 0), line("m-" + bid, 0, "spike", 0)]
    base = m1.patcher()["patcher"]
    p = dict(base, boxes=boxes, lines=lines, devicewidth=580.0,
             description="crate-capture v2 spike harness (#123): S1 S2 S3 S5",
             dependency_cache=[{"name": "spike.js", "bootpath": ".", "type": "TEXT", "implicit": 1}])
    return {"patcher": p}


def _keys(o):
    if isinstance(o, dict):
        for k, v in o.items():
            yield k
            yield from _keys(v)
    elif isinstance(o, list):
        for v in o:
            yield from _keys(v)


def check(p):
    errs = []
    if "project" in set(_keys(p)):
        errs.append('a "project" key is present (crashed Live in S2)')
    boxes = {b["box"]["id"]: b["box"] for b in p["patcher"]["boxes"]}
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
    js = SRC_JS.read_text(encoding="utf-8")
    for _, _, msg, _ in BUTTONS:
        if not re.search(r"^function %s\(" % msg.split()[0], js, re.M):
            errs.append("button message %s has no handler in spike.js" % msg)
    for h in ("fixtures", "loadready"):
        if not re.search(r"^function %s\(" % h, js, re.M):
            errs.append("spike.js lacks %s()" % h)
    node = SRC_NODE[0].read_text(encoding="utf-8")
    for h in re.findall(r'outlet\(0, "([a-z_]+)"', js):
        if 'addHandler("%s"' % h not in node:
            errs.append("spike.js sends %s but spike_node.mjs has no handler" % h)
    if m1.read_amxd(m1.amxd_bytes(p)) != p:
        errs.append("amxd round trip differs")
    return errs


def build():
    p = patcher()
    errs = check(p)
    if errs:
        print("\n".join(errs), file=sys.stderr)
        return 1
    OUTDIR.mkdir(parents=True, exist_ok=True)
    OUT.write_bytes(m1.amxd_bytes(p))
    for src in [SRC_JS] + SRC_NODE:
        shutil.copyfile(str(src), str(OUTDIR / src.name))
    (OUTDIR / "spike_main.mjs").write_text(SHIM, encoding="utf-8")
    print("wrote %s (+ spike.js, spike_main.mjs, spike_node.mjs, wavio.mjs)" % OUT)
    return 0


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    cmd = args[0] if args else "check"
    if cmd == "check":
        errs = check(patcher())
        print("\n".join(errs) if errs else "spike patcher OK")
        return 1 if errs else 0
    if cmd == "build":
        return build()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
