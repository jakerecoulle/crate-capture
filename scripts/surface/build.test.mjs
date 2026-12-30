import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSurface } from "./build.mjs";

test("make surface: engine/ holds the entry and every engine module, no spike, nothing that needs max-api at load", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crate-surface-build-"));
  const real = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
  fs.mkdirSync(path.join(repo, "device", "src", "node"), { recursive: true });
  fs.copyFileSync(path.join(real, "device", "surface_main.mjs"), path.join(repo, "device", "surface_main.mjs"));
  for (const f of fs.readdirSync(path.join(real, "device", "src", "node"))) {
    fs.copyFileSync(path.join(real, "device", "src", "node", f), path.join(repo, "device", "src", "node", f));
  }
  const { out, files } = buildSurface(repo);
  assert.ok(fs.existsSync(path.join(out, "surface_main.mjs")));
  assert.ok(files.includes("surface.mjs") && files.includes("device.mjs") && !files.includes("spike_node.mjs"));
  // every relative import of the engine resolves inside engine/
  for (const f of files) {
    const s = fs.readFileSync(path.join(out, "src", "node", f), "utf8");
    for (const [, rel] of s.matchAll(/from "(\.\/[^"]+)"/g)) assert.ok(fs.existsSync(path.join(out, "src", "node", rel)), `${f} -> ${rel}`);
  }
  fs.rmSync(repo, { recursive: true, force: true });
});
