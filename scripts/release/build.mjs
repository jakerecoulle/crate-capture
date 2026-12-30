// Release zip (#180): `make release` -> dist/CrateCapture-<version>.zip (+ .sha256). Unzips to one folder:
//   Crate Capture/Chrome Extension/   the built chrome-mv3 extension (manifest version = the release)
//   Crate Capture/Ableton Device/     CrateCapture.amxd, lom.js, node_main.mjs and the src/node files it imports
//   Crate Capture/Mac Capture.app     the menu-bar helper (#203), built on macOS by mac/scripts/build-app.sh
//                                     and passed in with --mac-app; left out when not given
//   Crate Capture/Start Here.html     offline install guide
//   Crate Capture/LICENSE
// No terminal, Node or repo needed to install it: Live runs the device with its own Node.
//
//   node scripts/release/build.mjs [--version 2.1.0] [--out dist] [--skip-extension-build] [--mac-app "path/Mac Capture.app"]
// Version: --version, else RELEASE_VERSION, else the tag (GITHUB_REF_NAME = v*), else the VERSION file.
// Node built-ins plus the `zip` command (macOS and Ubuntu have it).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TOP = "Crate Capture";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** The release version, without a leading "v". Throws on anything that is not x.y.z[-pre]. */
export function resolveVersion({ arg, env = process.env, repo = REPO } = {}) {
  let v = arg ?? env.RELEASE_VERSION;
  if (!v && env.GITHUB_REF_TYPE === "tag" && /^v\d/.test(env.GITHUB_REF_NAME ?? "")) v = env.GITHUB_REF_NAME;
  if (!v) v = fs.readFileSync(path.join(repo, "VERSION"), "utf8");
  v = String(v).trim().replace(/^v/, "");
  if (!SEMVER.test(v)) throw new Error(`version "${v}" is not x.y.z or x.y.z-pre`);
  return v;
}

/** Chrome's manifest "version" is 1-4 dot-separated integers: 2.1.0-rc.1 -> 2.1.0 (version_name keeps the full one). */
export function chromeVersion(v) { const m = SEMVER.exec(v); return `${m[1]}.${m[2]}.${m[3]}`; }

/** Every file node_main.mjs loads, following relative static and dynamic imports. Paths relative to deviceDir. */
export function deviceImportGraph(deviceDir, entry = "node_main.mjs") {
  const seen = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    const abs = path.join(deviceDir, rel);
    if (!fs.existsSync(abs)) throw new Error(`device import ${rel} is missing`);
    seen.add(rel);
    const src = fs.readFileSync(abs, "utf8");
    for (const m of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g))
      visit(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
  };
  visit(entry);
  return [...seen].sort();
}

/** The run-time files of the device: the .amxd, lom.js (loaded by [v8 lom.js]) and node_main.mjs's import graph. */
export function deviceFiles(deviceDir = path.join(REPO, "device")) {
  return ["CrateCapture.amxd", "lom.js", ...deviceImportGraph(deviceDir)];
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === ".DS_Store") continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) { fs.copyFileSync(s, d); fs.chmodSync(d, fs.statSync(s).mode & 0o777); }   // keep +x (the .app binary)
  }
}

export const MAC_APP = "Mac Capture.app";

/** A built Mac Capture.app: the parts the zip check also looks for. Throws with what is missing. */
export function checkMacApp(app) {
  const need = ["Contents/Info.plist", "Contents/MacOS/MacCapture", "Contents/_CodeSignature/CodeResources"];
  for (const n of need) if (!fs.existsSync(path.join(app, n))) throw new Error(`${MAC_APP}: missing ${n}`);
  if (!(fs.statSync(path.join(app, "Contents/MacOS/MacCapture")).mode & 0o111)) throw new Error(`${MAC_APP}: MacCapture is not executable`);
  const plist = fs.readFileSync(path.join(app, "Contents/Info.plist"), "utf8");
  for (const k of ["NSScreenCaptureUsageDescription", "LSUIElement"]) if (!plist.includes(`<key>${k}</key>`)) throw new Error(`${MAC_APP}: Info.plist has no ${k}`);
}

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Stage and zip. Returns {zip, sha256File, sha256, size, version, files}. */
export function buildRelease({ version, out = path.join(REPO, "dist"), repo = REPO, extDir = path.join(repo, "extension", ".output", "chrome-mv3"), macApp = null } = {}) {
  const v = version ?? resolveVersion({ repo });
  fs.mkdirSync(out, { recursive: true });
  const stageRoot = fs.mkdtempSync(path.join(out, ".stage-"));
  try {
    const top = path.join(stageRoot, TOP);

    // Chrome extension, stamped with the release version
    if (!fs.existsSync(path.join(extDir, "manifest.json"))) throw new Error("the extension build (chrome-mv3/manifest.json) is missing: run make extension first");
    const ext = path.join(top, "Chrome Extension");
    copyDir(extDir, ext);
    const m = JSON.parse(fs.readFileSync(path.join(ext, "manifest.json"), "utf8"));
    m.version = chromeVersion(v);
    if (m.version !== v) m.version_name = v; else delete m.version_name;
    fs.writeFileSync(path.join(ext, "manifest.json"), JSON.stringify(m, null, 2) + "\n");

    // Ableton device: run-time files only, with DEVICE_VERSION set to the release
    const devSrc = path.join(repo, "device"), dev = path.join(top, "Ableton Device");
    for (const rel of deviceFiles(devSrc)) {
      fs.mkdirSync(path.dirname(path.join(dev, rel)), { recursive: true });
      fs.copyFileSync(path.join(devSrc, rel), path.join(dev, rel));
    }
    const brain = path.join(dev, "src", "node", "device.mjs");
    const before = fs.readFileSync(brain, "utf8");
    const re = /^export const DEVICE_VERSION = "[^"]*";/m;
    if (!re.test(before)) throw new Error("DEVICE_VERSION line not found in device.mjs");
    fs.writeFileSync(brain, before.replace(re, `export const DEVICE_VERSION = ${JSON.stringify(v)};`));

    // Mac Capture (#203): built and ad-hoc signed on macOS; copied as is (a change would break the signature)
    if (macApp) { checkMacApp(macApp); copyDir(macApp, path.join(top, MAC_APP)); }

    // Start Here.html and LICENSE
    const guide = fs.readFileSync(path.join(repo, "scripts", "release", "start-here.html"), "utf8").replaceAll("{{VERSION}}", v);
    fs.writeFileSync(path.join(top, "Start Here.html"), guide);
    fs.copyFileSync(path.join(repo, "LICENSE"), path.join(top, "LICENSE"));

    const name = `CrateCapture-${v}.zip`, zip = path.join(out, name);
    fs.rmSync(zip, { force: true });
    // -X: no extra attributes (uid/gid, Mac resource forks), so the zip carries nothing from the build machine.
    execFileSync("zip", ["-r", "-X", "-q", zip, TOP], { cwd: stageRoot, stdio: "inherit" });
    const hash = sha256(zip), sha256File = `${zip}.sha256`;
    fs.writeFileSync(sha256File, `${hash}  ${name}\n`);
    const files = execFileSync("zip", ["-sf", zip], { encoding: "utf8" }).split("\n").map((l) => l.trim()).filter((l) => l.startsWith(TOP));
    return { zip, sha256File, sha256: hash, size: fs.statSync(zip).size, version: v, files };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

const isMain = (() => { try { return path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const version = resolveVersion({ arg: opt("--version") });
  if (!a.includes("--skip-extension-build")) {
    const extRoot = path.join(REPO, "extension");
    if (!fs.existsSync(path.join(extRoot, "node_modules"))) execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: extRoot, stdio: "inherit" });
    execFileSync("npx", ["wxt", "build"], { cwd: extRoot, stdio: "inherit" });
  }
  const macApp = opt("--mac-app") ? path.resolve(opt("--mac-app")) : null;
  const r = buildRelease({ version, out: path.resolve(opt("--out") ?? path.join(REPO, "dist")), macApp });
  console.log(`\nRELEASE OK ${r.version}: ${path.relative(process.cwd(), r.zip)} (${(r.size / 1024).toFixed(0)} KB, ${r.files.length} entries)`);
  console.log(`sha256 ${r.sha256}`);
}
