// make surface: copy the Node engine into surface/CrateCapture/engine/ so the folder the human copies into
// Live's Remote Scripts is self-contained. Writes only inside this repo. (#181 spike)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SKIP = new Set(["spike_node.mjs"]);   // the v2 spike only; not part of the engine

export function buildSurface(repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")) {
  const out = path.join(repo, "surface", "CrateCapture", "engine");
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, "src", "node"), { recursive: true });
  fs.copyFileSync(path.join(repo, "device", "surface_main.mjs"), path.join(out, "surface_main.mjs"));
  const src = path.join(repo, "device", "src", "node");
  const files = fs.readdirSync(src).filter((f) => f.endsWith(".mjs") && !SKIP.has(f)).sort();
  for (const f of files) fs.copyFileSync(path.join(src, f), path.join(out, "src", "node", f));
  return { out, files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { files } = buildSurface();
  console.log(`surface/CrateCapture/engine: surface_main.mjs + ${files.length} engine files`);
  console.log("Next: copy surface/CrateCapture into Live's Remote Scripts folder (docs/control-surface.md).");
}
