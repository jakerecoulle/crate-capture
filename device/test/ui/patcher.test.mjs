// The F14 patcher generator (device/tools/f14_patcher.py): invariants hold, and the check really catches
// a "project" block (it crashed Live in S2), a dangling line, and a button with no Node handler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOOLS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../tools");
const py = (code) => execFileSync("python3", ["-c", `import sys, json; sys.path.insert(0, ${JSON.stringify(TOOLS)}); import f14_patcher as f\n${code}`], { encoding: "utf8" });

test("f14_patcher check passes on the generated patcher", () => {
  const out = execFileSync("python3", [path.join(TOOLS, "f14_patcher.py"), "check"], { encoding: "utf8" });
  assert.match(out, /f14 patcher OK/);
});

test("f14_patcher check catches a project block, a dangling line and an unhandled button", () => {
  const errs = JSON.parse(py(`
p = f.patcher(); p["patcher"]["project"] = {}
a = f.check(p)
p = f.patcher(); p["patcher"]["lines"].append({"patchline": {"source": ["nope", 0], "destination": ["f14-node", 0]}})
b = f.check(p)
f.BUTTONS.append(("x", "x", "ui_nothing", [0, 0, 1, 1]))
c = f.check(f.patcher())
print(json.dumps([a, b, c]))`));
  assert.ok(errs[0].some((e) => /project/.test(e)));
  assert.ok(errs[1].some((e) => /missing box/.test(e)));
  assert.ok(errs[2].some((e) => /ui_nothing has no handler/.test(e)));
});
