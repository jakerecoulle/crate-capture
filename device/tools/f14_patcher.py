"""F14 patcher generator: the CrateCapture device with the panel. stdlib only, Python >= 3.9.

  python3 device/tools/f14_patcher.py check    build in memory and assert the invariants below (node tests run this)
  python3 device/tools/f14_patcher.py build    write device/build/CrateCapture-f14.amxd (+ lom.js, observe.js next to it)
  python3 device/tools/f14_patcher.py install  build, then copy it over device/CrateCapture.amxd (leader, before the Live run)

Reuses device/tools/m1_insert.py (F2) for the box helpers and the .amxd container; the F2 self-test
objects (UDP, Self-test button) stay as they are.
Invariants (check):
  * no "project" key anywhere: a hand-written project block crashed Live (S2)
  * every patchline joins two existing boxes, on existing outlets and inlets
  * every message a button sends has a handler in device/src/node/ui.mjs attachToMax
  * every widget ui.mjs renders is routed
Wiring:
  node.script main.mjs  <- /lom/result, /lom/log (v8 lom.js); selection, sup_state, script start (v8 observe.js);
                           drop (live.drop); ui_* (buttons)
  node.script outlet 0  -> exec -> lom.js; lom ping -> lom.js; status -> observe.js node_status; panel ... -> widgets
  node.script outlet 1  -> "running 0|1" -> observe.js node_running (supervisor, F8 A16)
The device holds no absolute path: node.script loads node_main.mjs from the device folder (like lom.js).
Open Live facts (checked in device/tools/f14_fixture_set.md): node.script finding node_main.mjs next to the .amxd; the
dumpout "running" message; textbutton left outlet on click; live.drop output form.
"""

import re
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import m1_insert as m1  # noqa: E402

DEVICE = HERE.parent
NODE_SHIM = "node_main.mjs"   # device/node_main.mjs: resolved by Max next to the .amxd (no absolute path)
UI_MJS = DEVICE / "src" / "node" / "ui.mjs"
OBSERVE_SRC = DEVICE / "src" / "live" / "observe.js"
BUILD = DEVICE / "build"
OUT = BUILD / "CrateCapture-f14.amxd"

PANEL_WIDGETS = ["status", "badge", "banner", "counts", "tab", "list", "detail", "button", "note", "analysis", "prompt", "legend"]

# (id, label, message, presentation rect); "restart_click" goes to observe.js, the rest to node.script
BUTTONS = [
    ("tab-review", "Needs review", "ui_tab review", [8, 64, 80, 18]),
    ("tab-audit", "Audit", "ui_tab audit", [92, 64, 50, 18]),
    ("tab-inbox", "Inbox", "ui_tab inbox", [146, 64, 50, 18]),
    ("legend", "i", "ui_legend", [588, 4, 18, 18]),
    ("bpm-ok", "BPM ok", "ui_answer bpm confirm", [8, 250, 56, 18]),
    ("bpm-x2", "x2", "ui_answer bpm double", [68, 250, 30, 18]),
    ("bpm-half", "/2", "ui_answer bpm half", [102, 250, 30, 18]),
    ("key-ok", "Key ok", "ui_answer key confirm", [136, 250, 56, 18]),
    ("key-rel", "Relative", "ui_answer key relative", [196, 250, 60, 18]),
    ("both-ok", "Confirm both", "ui_answer both confirm", [260, 250, 84, 18]),
    ("skip", "Skip", "ui_skip", [348, 250, 40, 18]),
    ("retry", "Retry insert", "ui_retry", [392, 250, 80, 18]),
    ("insert", "Insert", "ui_insert", [8, 272, 50, 18]),
    ("insert-all", "Insert all", "ui_insert_all", [62, 272, 64, 18]),
    ("insert-all-yes", "Yes, insert all", "ui_insert_all 1", [130, 272, 90, 18]),
    ("cancel-all", "Cancel", "ui_cancel_all", [224, 272, 50, 18]),
    ("dismiss", "Dismiss", "ui_dismiss", [278, 272, 56, 18]),
    ("ack", "Got it", "ui_ack_banner", [520, 26, 60, 18]),
    ("analyze", "Analyze", "ui_analyze", [620, 64, 60, 18]),
    ("ov-x2", "Use x2", "ui_override bpm double", [684, 64, 50, 18]),
    ("ov-half", "Use /2", "ui_override bpm half", [738, 64, 50, 18]),
    ("apply", "Apply", "ui_apply", [792, 64, 44, 18]),
    ("prompt-yes", "Yes", "ui_prompt yes", [620, 250, 40, 18]),
    ("prompt-no", "No", "ui_prompt no", [664, 250, 40, 18]),
    ("restart", "Restart Node", "restart_click", [8, 296, 90, 18]),
]
KEYS = ["%s %s" % (t, m) for t in ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"] for m in ["major", "minor"]]
RECTS = {"status": [8, 4, 500, 18], "badge": [512, 4, 72, 18], "banner": [8, 26, 508, 34], "counts": [200, 64, 400, 18],
         "detail": [8, 108, 600, 138], "note": [340, 272, 270, 18], "analysis": [620, 130, 216, 116],
         "prompt": [620, 230, 216, 18], "legend": [8, 320, 600, 90]}


def patcher():
    base = m1.patcher()["patcher"]
    boxes, lines = list(base["boxes"]), list(base["lines"])
    box, obj, line = m1.box, m1.obj, m1.line
    y = 460

    def add(b):
        boxes.append(b)

    add(obj("f14-node", "node.script %s @autostart 1 @watch 0" % NODE_SHIM, [400, y, 300, 22], 1, 2))
    add(obj("f14-node-route", "route exec lom status panel", [400, y + 30, 200, 22], 1, 5))
    add(obj("f14-dump", "route running", [720, y + 30, 90, 22], 1, 2))
    add(obj("f14-exec", "prepend exec", [400, y + 60, 80, 22], 1, 1))
    add(obj("f14-observe", "v8 observe.js", [800, y, 100, 22], 1, 1))
    add(obj("f14-obs-route", "route selection node_cmd sup_state", [800, y + 30, 210, 22], 1, 4))
    add(obj("f14-pre-sel", "prepend selection", [800, y + 60, 100, 22], 1, 1))
    add(obj("f14-pre-sup", "prepend sup_state", [960, y + 60, 100, 22], 1, 1))
    add(obj("f14-pre-run", "prepend node_running", [720, y + 60, 120, 22], 1, 1))
    add(obj("f14-pre-st", "prepend node_status", [560, y + 90, 120, 22], 1, 1))
    add(obj("f14-metro", "metro 1000 @active 1", [800, y - 30, 120, 22], 2, 1, ["bang"]))
    add(box("f14-tick", "message", [930, y - 30, 40, 22], "tick", 2, 1))
    add(box("f14-drop", "live.drop", [8, 420, 200, 40], None, 1, 2, pres=[620, 90, 216, 36]))
    add(obj("f14-pre-drop", "prepend drop", [220, 430, 80, 22], 1, 1))
    lines += [
        line("obj-msg-ready", 0, "f14-observe", 0),
        line("f14-node", 0, "f14-node-route", 0),
        line("f14-node", 1, "f14-dump", 0),
        line("f14-node-route", 0, "f14-exec", 0),
        line("f14-exec", 0, "obj-v8", 0),
        line("f14-node-route", 1, "obj-v8", 0),    # "lom ping" -> "ping"
        line("f14-node-route", 2, "f14-pre-st", 0),
        line("f14-pre-st", 0, "f14-observe", 0),
        line("obj-v8", 0, "f14-node", 0),          # /lom/result and /lom/log
        line("f14-dump", 0, "f14-pre-run", 0),
        line("f14-pre-run", 0, "f14-observe", 0),
        line("f14-observe", 0, "f14-obs-route", 0),
        line("f14-obs-route", 0, "f14-pre-sel", 0),
        line("f14-pre-sel", 0, "f14-node", 0),
        line("f14-obs-route", 1, "f14-node", 0),   # "script start"
        line("f14-obs-route", 2, "f14-pre-sup", 0),
        line("f14-pre-sup", 0, "f14-node", 0),
        line("f14-metro", 0, "f14-tick", 0),
        line("f14-tick", 0, "f14-observe", 0),
        line("f14-drop", 0, "f14-pre-drop", 0),
        line("f14-pre-drop", 0, "f14-node", 0),
    ]
    add(obj("f14-panel", "route " + " ".join(PANEL_WIDGETS), [400, y + 120, 520, 22], 1, len(PANEL_WIDGETS) + 1))
    lines.append(line("f14-node-route", 3, "f14-panel", 0))
    for i, w in enumerate(PANEL_WIDGETS):
        x = 400 + i * 44
        if w in ("tab", "button"):   # state only; Node refuses disabled actions itself
            add(obj("f14-w-%s" % w, "print CrateCapture-%s" % w, [x, y + 200, 120, 22], 1, 0))
            lines.append(line("f14-panel", i, "f14-w-%s" % w, 0))
        elif w == "list":
            add(obj("f14-list-route", "route clear append", [x, y + 150, 120, 22], 1, 3))
            add(box("f14-msg-clear", "message", [x + 130, y + 150, 40, 22], "clear", 2, 1))
            add(obj("f14-pre-append", "prepend append", [x + 180, y + 150, 90, 22], 1, 1))
            add(box("f14-w-list", "umenu", [x, y + 240, 300, 22], None, 1, 3, ["int", "", ""], pres=[8, 86, 600, 20]))
            add(obj("f14-pre-select", "prepend ui_select", [x, y + 270, 100, 22], 1, 1))
            lines += [line("f14-panel", i, "f14-list-route", 0), line("f14-list-route", 0, "f14-msg-clear", 0),
                      line("f14-msg-clear", 0, "f14-w-list", 0), line("f14-list-route", 1, "f14-pre-append", 0),
                      line("f14-pre-append", 0, "f14-w-list", 0), line("f14-w-list", 0, "f14-pre-select", 0),
                      line("f14-pre-select", 0, "f14-node", 0)]
        else:
            add(obj("f14-set-%s" % w, "prepend set", [x, y + 170, 70, 22], 1, 1))
            add(box("f14-w-%s" % w, "textedit", [x, y + 300, 200, 40], None, 1, 4, ["", "int", "", ""],
                    pres=RECTS[w], readonly=1))
            lines += [line("f14-panel", i, "f14-set-%s" % w, 0), line("f14-set-%s" % w, 0, "f14-w-%s" % w, 0)]
    for n, (bid, label, msg, pres) in enumerate(BUTTONS):
        by = y + 400 + n * 26
        add(box("f14-b-%s" % bid, "textbutton", [20, by, 90, 20], label, 1, 3, ["", "", "int"], pres=pres))
        add(box("f14-m-%s" % bid, "message", [120, by, 160, 22], msg, 2, 1))
        lines += [line("f14-b-%s" % bid, 0, "f14-m-%s" % bid, 0),
                  line("f14-m-%s" % bid, 0, "f14-observe" if msg == "restart_click" else "f14-node", 0)]
    yy = y + 400 + len(BUTTONS) * 26
    add(box("f14-bpm-in", "textedit", [20, yy, 80, 22], None, 1, 4, ["", "int", "", ""], pres=[476, 250, 50, 18]))
    add(obj("f14-pre-bpm", "prepend ui_answer bpm type", [110, yy, 160, 22], 1, 1))
    add(box("f14-key-menu", "umenu", [20, yy + 30, 100, 22], None, 1, 3, ["int", "", ""], pres=[530, 250, 80, 18], items=KEYS))
    add(obj("f14-pre-key", "prepend ui_answer key pick", [130, yy + 30, 160, 22], 1, 1))
    lines += [line("f14-bpm-in", 0, "f14-pre-bpm", 0), line("f14-pre-bpm", 0, "f14-node", 0),
              line("f14-key-menu", 1, "f14-pre-key", 0), line("f14-pre-key", 0, "f14-node", 0)]
    p = dict(base, boxes=boxes, lines=lines, devicewidth=840.0,
             description="crate-capture: inserts captures into Live; panel for review, audit, inbox, analyze (F14)")
    p["dependency_cache"] = [{"name": "lom.js", "bootpath": ".", "type": "TEXT", "implicit": 1},
                             {"name": "observe.js", "bootpath": ".", "type": "TEXT", "implicit": 1}]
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
    for b in p["patcher"]["boxes"]:
        t = b["box"].get("text") or ""
        if re.search(r"(^|\s)/(Users|home|private|tmp|Volumes)/", t):
            errs.append("absolute path baked into %s: %s" % (b["box"]["id"], t))
    if "project" in set(_keys(p)):
        errs.append('a "project" key is present (crashed Live in S2)')
    boxes = {b["box"]["id"]: b["box"] for b in p["patcher"]["boxes"]}
    if len(boxes) != len(p["patcher"]["boxes"]):
        errs.append("duplicate box ids")
    for ln in p["patcher"]["lines"]:
        (s, so), (d, di) = ln["patchline"]["source"], ln["patchline"]["destination"]
        if s not in boxes or d not in boxes:
            errs.append("line %s -> %s: missing box" % (s, d))
            continue
        if so >= boxes[s]["numoutlets"]:
            errs.append("line %s outlet %d: only %d outlets" % (s, so, boxes[s]["numoutlets"]))
        if di >= boxes[d]["numinlets"]:
            errs.append("line %s inlet %d: only %d inlets" % (d, di, boxes[d]["numinlets"]))
    ui = UI_MJS.read_text(encoding="utf-8")
    handled = set(re.findall(r'guard\("([a-z_]+)"', ui))
    for _, _, msg, _ in BUTTONS:
        name = msg.split()[0]
        if name != "restart_click" and name not in handled:
            errs.append("button message %s has no handler in ui.mjs" % name)
    for extra in ("ui_select", "selection", "drop", "sup_state"):
        if extra not in handled:
            errs.append("%s has no handler in ui.mjs" % extra)
    rendered = set(re.findall(r'out\.push\(\["([a-z_]+)"', ui))
    missing = rendered - set(PANEL_WIDGETS)
    if missing:
        errs.append("ui.mjs renders widgets the patcher does not route: %s" % sorted(missing))
    if m1.read_amxd(m1.amxd_bytes(p)) != p:
        errs.append("amxd round trip differs")
    return errs


def build(install=False):
    p = patcher()
    errs = check(p)
    if errs:
        print("\n".join(errs), file=sys.stderr)
        return 1
    BUILD.mkdir(exist_ok=True)
    OUT.write_bytes(m1.amxd_bytes(p))
    for src in (m1.LOM_SRC, OBSERVE_SRC):
        shutil.copyfile(str(src), str(BUILD / src.name))
    shim = (DEVICE / NODE_SHIM).read_text(encoding="utf-8").replace('"./src/node/', '"../src/node/')
    (BUILD / NODE_SHIM).write_text(shim, encoding="utf-8")   # build/ sits one level below device/
    print("wrote %s" % OUT)
    if install:
        shutil.copyfile(str(OUT), str(m1.AMXD))
        for src in (m1.LOM_SRC, OBSERVE_SRC):
            shutil.copyfile(str(src), str(DEVICE / src.name))
        print("installed %s (+ lom.js, observe.js next to it)" % m1.AMXD)
    return 0


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    cmd = args[0] if args else "check"
    if cmd == "check":
        p = patcher()
        errs = check(p)
        print("\n".join(errs) if errs else "f14 patcher OK (%d boxes, %d lines)" % (len(p["patcher"]["boxes"]), len(p["patcher"]["lines"])))
        return 1 if errs else 0
    if cmd in ("build", "install"):
        return build(install=cmd == "install")
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
