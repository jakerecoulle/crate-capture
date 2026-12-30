// Zero-setup check of the release zip (#180): proves the zip works with no `make setup` and no repo checkout.
//   node scripts/release/check_zip.mjs [dist/CrateCapture-x.y.z.zip] [--port 47909] [--node /path/to/node] [--require-mac]
// --require-mac: fail unless the zip has "Crate Capture/Mac Capture.app" (the release workflow passes it).
//
// 1. Unzips into a fresh temp dir (ditto on macOS, like Archive Utility; unzip elsewhere).
// 2. macOS: sets com.apple.quarantine on every file, as a Safari/Chrome download does.
// 3. Checks the layout: Chrome Extension (manifest stamped with the version), Ableton Device (run-time files
//    only), Start Here.html, LICENSE; nothing from tests, node_modules or a build machine's home.
// 4. Runs the device's real node entry (Ableton Device/node_main.mjs) with Live's bundled Node if present, and
//    with this Node. Max is replaced by a stub `max-api` in the temp dir (outside the unzipped folder) that runs
//    the zip's own lom.js on FakeLive. HOME is a temp dir with relay_url "off", so nothing touches the network.
//    Then: GET /v2/status on a test port answers with the release version, and a WAV POSTed from a fake
//    chrome-extension:// origin is placed on a new track.
// Test ports only (47893-47911); never 47823.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REPO, TOP, MAC_APP, checkMacApp } from "./build.mjs";

const LIVE_NODE_GLOB_DIR = "/Applications";
const LIVE_NODE_IN_APP = "Contents/App-Resources/Max/Max.app/Contents/Resources/C74/packages/Node for Max/source/bin/osx/node/node";
const EXT_ORIGIN = "chrome-extension://" + "abcdefghijklmnop".repeat(2);
const REQUIRED = [
  `${TOP}/Start Here.html`, `${TOP}/LICENSE`, `${TOP}/Chrome Extension/manifest.json`,
  `${TOP}/Ableton Device/CrateCapture.amxd`, `${TOP}/Ableton Device/lom.js`, `${TOP}/Ableton Device/node_main.mjs`,
  `${TOP}/Ableton Device/src/node/device.mjs`,
];
const FORBIDDEN = [/(^|\/)test(s)?\//, /node_modules/, /spike/, /\.DS_Store$/, /__MACOSX/, /\.py$/, /(^|\/)tools\//, /\.map$/];

/** Live's bundled Node (newest Live 12 first), or null. */
export function liveNode() {
  if (process.platform !== "darwin") return null;
  let apps = [];
  try { apps = fs.readdirSync(LIVE_NODE_GLOB_DIR).filter((n) => /^Ableton Live 12.*\.app$/.test(n)).sort().reverse(); } catch { return null; }
  for (const a of apps) { const p = path.join(LIVE_NODE_GLOB_DIR, a, LIVE_NODE_IN_APP); if (fs.existsSync(p)) return p; }
  return null;
}

function listFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(p, base) : [path.relative(base, p).split(path.sep).join("/")];
  });
}

/** Layout and content checks on an unpacked zip. Returns a list of problems (empty = fine). */
export function checkLayout(unpacked, version, { requireMac = false } = {}) {
  const files = listFiles(unpacked), problems = [];
  const mac = path.join(unpacked, TOP, MAC_APP);
  if (fs.existsSync(mac)) { try { checkMacApp(mac); } catch (e) { problems.push(e.message); } }
  else if (requireMac) problems.push(`missing ${TOP}/${MAC_APP}`);
  for (const r of REQUIRED) if (!files.includes(r)) problems.push(`missing ${r}`);
  for (const f of files) {
    if (!f.startsWith(`${TOP}/`)) problems.push(`outside "${TOP}/": ${f}`);
    if (FORBIDDEN.some((re) => re.test(f))) problems.push(`should not ship: ${f}`);
  }
  for (const f of files.filter((x) => /\.(m?js|json|html|txt|md)$/.test(x))) {
    const t = fs.readFileSync(path.join(unpacked, f), "utf8");
    if (/\/Users\/[A-Za-z]|\/home\/runner|\/private\/var\/folders/.test(t)) problems.push(`a build machine path is in ${f}`);
    if (t.includes("{{VERSION}}")) problems.push(`unfilled {{VERSION}} in ${f}`);
  }
  try {
    const m = JSON.parse(fs.readFileSync(path.join(unpacked, `${TOP}/Chrome Extension/manifest.json`), "utf8"));
    if ((m.version_name ?? m.version) !== version) problems.push(`manifest version ${m.version_name ?? m.version}, want ${version}`);
  } catch (e) { problems.push(`manifest.json: ${e.message}`); }
  try {
    const d = fs.readFileSync(path.join(unpacked, `${TOP}/Ableton Device/src/node/device.mjs`), "utf8");
    if (!d.includes(`export const DEVICE_VERSION = ${JSON.stringify(version)};`)) problems.push(`device.mjs DEVICE_VERSION is not ${version}`);
  } catch (e) { problems.push(`device.mjs: ${e.message}`); }
  return problems;
}

/** A stub max-api package in `work/node_modules` (outside the unzipped folder). It runs the zip's lom.js on FakeLive. */
function writeMaxStub(work, lomPath, wavioPath) {
  const dir = path.join(work, "node_modules", "max-api");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "max-api", type: "module", main: "index.mjs" }));
  const fakeLom = pathToFileURL(path.join(REPO, "device", "test", "lom", "fake_lom.mjs")).href;
  fs.writeFileSync(path.join(dir, "index.mjs"), `// Generated by check_zip.mjs: Max stand-in for the zero-setup check.
import fs from "node:fs";
import { FakeLive, loadLom } from ${JSON.stringify(fakeLom)};
import { parseWav } from ${JSON.stringify(pathToFileURL(wavioPath).href)};
const handlers = {};
const fake = new FakeLive({ existingTracks: 2,
  resolveFile: (p) => { try { const i = parseWav(fs.readFileSync(p)); return { lengthSec: i.frames / i.sampleRate, sampleRate: i.sampleRate }; } catch { return null; } } });
const h = loadLom(fake, { src: fs.readFileSync(${JSON.stringify(lomPath)}, "utf8") });
h.ctx.outlet = (_n, addr, v) => {
  if (addr === "/lom/result") setImmediate(() => { handlers["/lom/result"]?.(v); console.log("[fake] tracks " + fake.tracks.length); });
};
const t0 = Date.now();
setInterval(() => {
  fake.time = Math.max(fake.time, Date.now() - t0);
  fake.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
  while (fake.timers.length && fake.timers[0].at <= fake.time) fake.timers.shift().fn();
}, 10);
export default {
  post: (...a) => console.log("[max]", ...a),
  outlet: (name, ...a) => {
    if (name === "exec") setImmediate(() => { h.ctx.messagename = "exec"; h.ctx.exec(a.join(" ")); });
    else if (name === "abort") h.ctx.abort(a[0]);
    else if (name === "ui") console.log("[ui] " + a.join(" "));
  },
  addHandler: (n, fn) => { handlers[n] = fn; },
};
`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(200); }
  throw new Error(`timed out waiting for ${what}${last ? ` (${last.message})` : ""}`);
}

/** Run Ableton Device/node_main.mjs from the unpacked zip with `nodeBin`; check /v2/status and one drop. */
export async function runDevice({ unpacked, work, nodeBin, port, version }) {
  const devDir = path.join(unpacked, TOP, "Ableton Device");
  const home = fs.mkdtempSync(path.join(work, "home-"));
  const cfgDir = path.join(home, "Library", "Application Support", "CrateCapture");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ relay_url: "off" }));
  const out = [];
  const child = spawn(nodeBin, [path.join(devDir, "node_main.mjs")], {
    cwd: work, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: os.tmpdir(), CRATE_CAPTURE_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => out.push(String(d)));
  child.stderr.on("data", (d) => out.push(String(d)));
  let exited = null;
  child.on("exit", (c) => { exited = c; });
  const base = `http://127.0.0.1:${port}`;
  try {
    const status = await waitFor(async () => {
      if (exited !== null) throw new Error(`node exited ${exited}`);
      const s = await (await fetch(`${base}/v2/status`)).json();
      return s.live ? s : null;
    }, 15000, "/v2/status with Live answering");
    if (status.api !== 2) throw new Error(`status api ${status.api}`);
    if (status.device_version !== version) throw new Error(`device_version ${status.device_version}, want ${version}`);
    if (status.phone?.relay !== "not_set_up") throw new Error(`relay "off" should leave the phone off, got ${status.phone?.relay}`);

    const { tone } = await import(pathToFileURL(path.join(devDir, "src", "node", "wavio.mjs")).href);
    const r = await fetch(`${base}/v2/drops`, {
      method: "POST", body: tone({ seconds: 1, dbfs: -20 }),
      headers: { Origin: EXT_ORIGIN, "Content-Type": "audio/wav", "X-Drop-Id": "0190a1b2-c3d4-7e5f-8a9b-000000000180",
        "X-Drop-Name": encodeURIComponent("Release check"), "X-Drop-Source": "chrome" },
    });
    const body = await r.json();
    if (r.status !== 200 || body.state !== "placed") throw new Error(`drop: HTTP ${r.status} ${JSON.stringify(body)}`);
    if (r.headers.get("access-control-allow-origin") !== EXT_ORIGIN) throw new Error("drop: no CORS header for the extension origin");
    const wav = path.join(home, "Music", "crate-capture");
    if (!fs.existsSync(wav) || !listFiles(wav).some((f) => f.endsWith(".wav"))) throw new Error(`no WAV saved under the temp HOME`);
    const log = fs.readFileSync(path.join(cfgDir, "device.log"), "utf8");
    if (!log.includes(`device ${version} listening on 127.0.0.1:${port}`)) throw new Error("device.log has no listening line");
    return { nodeVersion: execFileSync(nodeBin, ["--version"], { encoding: "utf8" }).trim(), status, drop: body };
  } catch (e) {
    e.message += `\n--- device output ---\n${out.join("").slice(-3000)}`;
    throw e;
  } finally {
    child.kill("SIGTERM");
    await waitFor(() => exited !== null, 5000, "node to exit").catch(() => child.kill("SIGKILL"));
  }
}

export async function checkZip(zip, { port = 47909, nodes, requireMac = false } = {}) {
  if (port < 47893 || port > 47911) throw new Error(`port ${port} is outside the test range 47893-47911`);
  const version = /CrateCapture-(.+)\.zip$/.exec(path.basename(zip))?.[1];
  if (!version) throw new Error(`${zip} is not named CrateCapture-<version>.zip`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "crate-zipcheck-"));
  try {
    const unpacked = path.join(work, "Downloads");
    fs.mkdirSync(unpacked);
    if (process.platform === "darwin") execFileSync("ditto", ["-x", "-k", zip, unpacked]);
    else execFileSync("unzip", ["-q", zip, "-d", unpacked]);
    let quarantined = false;
    if (process.platform === "darwin") {
      const q = `0083;${Math.floor(Date.now() / 1000).toString(16)};Chrome;`;
      execFileSync("xattr", ["-r", "-w", "com.apple.quarantine", q, path.join(unpacked, TOP)]);
      const probe = execFileSync("xattr", ["-p", "com.apple.quarantine", path.join(unpacked, TOP, "Ableton Device", "node_main.mjs")], { encoding: "utf8" });
      quarantined = probe.startsWith("0083;");
    }
    const problems = checkLayout(unpacked, version, { requireMac });
    if (problems.length) throw new Error(`layout:\n  ${problems.join("\n  ")}`);
    writeMaxStub(work, path.join(unpacked, TOP, "Ableton Device", "lom.js"), path.join(unpacked, TOP, "Ableton Device", "src", "node", "wavio.mjs"));
    const bins = nodes ?? [...new Set([liveNode(), process.execPath].filter(Boolean))];
    const runs = [];
    for (const nodeBin of bins) runs.push({ nodeBin, ...(await runDevice({ unpacked, work, nodeBin, port, version })) });
    return { version, quarantined, files: listFiles(unpacked).length, runs, mac: fs.existsSync(path.join(unpacked, TOP, MAC_APP)) };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const isMain = (() => { try { return path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const skip = new Set([opt("--port"), opt("--node")]);
  let zip = a.find((x) => !x.startsWith("--") && !skip.has(x));
  if (!zip) {
    const dist = path.join(REPO, "dist");
    const zips = fs.existsSync(dist) ? fs.readdirSync(dist).filter((f) => /^CrateCapture-.+\.zip$/.test(f)).map((f) => path.join(dist, f)) : [];
    zip = zips.sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
    if (!zip) { console.error("FAIL no dist/CrateCapture-*.zip: run make release first"); process.exit(1); }
  }
  try {
    const r = await checkZip(path.resolve(zip), { port: Number(opt("--port") ?? 47909), requireMac: a.includes("--require-mac"), ...(opt("--node") ? { nodes: [opt("--node")] } : {}) });
    console.log(`PASS layout: ${r.files} files, version ${r.version}`);
    console.log(r.mac ? `PASS ${MAC_APP}: Info.plist, executable, ad-hoc signature present` : `SKIP ${MAC_APP} (not in this zip)`);
    console.log(process.platform === "darwin" ? `PASS quarantine: com.apple.quarantine set on every file (${r.quarantined ? "verified" : "NOT verified"})` : "SKIP quarantine (not macOS)");
    for (const x of r.runs) {
      const who = x.nodeBin.includes("Node for Max") ? "Live's bundled Node" : "this Node";
      console.log(`PASS device on ${who} ${x.nodeVersion}: /v2/status ${x.status.device_version}, Live at ${x.status.live.tempo} BPM; drop placed on track ${x.drop.track_number} at bar ${x.drop.bar}`);
    }
    console.log("ZIP CHECK OK");
  } catch (e) {
    console.error(`FAIL ${e.message}`);
    process.exit(1);
  }
}
