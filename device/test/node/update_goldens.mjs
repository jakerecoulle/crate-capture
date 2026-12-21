// Regenerate the golden op lists: node device/test/node/update_goldens.mjs
// Review every diff by hand: the goldens ARE the acceptance (F8-O01).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planInsert } from "../../src/node/plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const EXAMPLES = path.resolve(here, "../../../contracts/examples/valid");
export function goldenSources() {
  const out = [];
  for (const f of fs.readdirSync(EXAMPLES).filter((f) => /^event\..*\.json$/.test(f)).sort()) out.push(path.join(EXAMPLES, f));
  for (const f of fs.readdirSync(path.join(here, "events")).sort()) out.push(path.join(here, "events", f));
  return out;
}
export const goldenPath = (src) => path.join(here, "golden", path.basename(src).replace(/\.json$/, ".ops.json"));
export function planFor(ev) {
  if (ev.type !== "capture.insert") return null;   // review.changed: no ops
  const p = planInsert(ev);
  if (!p.ok) throw new Error(`${ev.seq}: ${p.error.code} ${p.error.message}`);
  return p.request;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const src of goldenSources()) {
    const plan = planFor(JSON.parse(fs.readFileSync(src, "utf8")));
    fs.writeFileSync(goldenPath(src), JSON.stringify(plan, null, 1) + "\n");
    console.log(path.relative(process.cwd(), goldenPath(src)));
  }
}
