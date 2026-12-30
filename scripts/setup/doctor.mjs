// `make doctor` (#127): checks a Crate Capture install and prints one line per check.
//   node scripts/setup/doctor.mjs [--port N] [--ext-id ID] [--skip-live] [--json]
// Env: CRATE_PORT, EXT_ID, DOCTOR_SKIP_LIVE=1. Exit 0 when no check FAILs (WARN and SKIP pass).
// Node built-ins only. Read-only: it never writes a file and never touches Ableton's folders.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AMXD, DEFAULT_RELAY_URL, DEVICE_PORT, EXT_DIR, EXT_ID_RE, MIN_NODE, REPO, nodeOk, supportDir, unpackedId } from "./lib.mjs";

const V1_AGENT = "com.cratecapture.service";

const pass = (name, detail) => ({ name, status: "PASS", detail });
const warn = (name, detail, fix, code) => ({ name, status: "WARN", detail, fix, code });
const fail = (name, detail, fix, code) => ({ name, status: "FAIL", detail, fix, code });
const skip = (name, detail) => ({ name, status: "SKIP", detail });

export function checkNode(version = process.versions.node) {
  return nodeOk(version)
    ? pass("node", `Node ${version}`)
    : fail("node", `Node ${version} is too old`, `Install Node ${MIN_NODE.join(".")} or newer (brew install node), then make setup`, "NODE_OLD");
}

export function checkExtensionBuild(extDir = EXT_DIR) {
  const mf = path.join(extDir, "manifest.json");
  if (!fs.existsSync(mf)) return fail("extension build", `${mf} is missing`, "make setup", "EXT_NOT_BUILT");
  let m;
  try { m = JSON.parse(fs.readFileSync(mf, "utf8")); } catch (e) { return fail("extension build", `manifest.json does not parse: ${e.message}`, "make setup", "EXT_NOT_BUILT"); }
  const problems = [];
  if (m.manifest_version !== 3) problems.push("not manifest v3");
  if (!(m.host_permissions || []).includes("http://127.0.0.1/*")) problems.push("host_permissions lacks http://127.0.0.1/*");
  if (m.key) problems.push("manifest has a key (v2 ships none)");
  const sw = m.background?.service_worker;
  if (!sw || !fs.existsSync(path.join(extDir, sw))) problems.push(`service worker ${sw ?? "(none)"} missing`);
  return problems.length
    ? fail("extension build", problems.join("; "), "make setup", "EXT_NOT_BUILT")
    : pass("extension build", `${extDir} (${m.name} ${m.version})`);
}

export function checkDeviceFiles(repo = REPO) {
  const dev = path.join(repo, "device");
  const need = ["CrateCapture.amxd", "lom.js", "node_main.mjs", "src/node/device.mjs", "src/live/lom.js"];
  const missing = need.filter((f) => !fs.existsSync(path.join(dev, f)));
  if (missing.length) return fail("device files", `missing in device/: ${missing.join(", ")}`, "git checkout -- device && make setup", "DEVICE_FILES");
  const amxd = fs.readFileSync(path.join(dev, "CrateCapture.amxd"));
  if (amxd.subarray(0, 4).toString("latin1") !== "ampf") return fail("device files", "CrateCapture.amxd has no ampf header", "git checkout -- device/CrateCapture.amxd", "DEVICE_FILES");
  if (!fs.readFileSync(path.join(dev, "lom.js")).equals(fs.readFileSync(path.join(dev, "src/live/lom.js"))))
    return fail("device files", "device/lom.js differs from device/src/live/lom.js", "make device", "DEVICE_FILES");
  return pass("device files", path.join(dev, "CrateCapture.amxd"));
}

/** The unpacked id this build will get, its format, and (when given) the id Chrome shows. */
export function checkExtensionId({ extDir = EXT_DIR, given = "", home = os.homedir() } = {}) {
  if (!fs.existsSync(extDir)) return skip("extension id", "no build yet");
  const id = unpackedId(extDir);
  if (!EXT_ID_RE.test(id)) return fail("extension id", `computed id ${id} is not 32 letters a-p`, "Report this", "EXT_ID_FORMAT");
  if (given && !EXT_ID_RE.test(given))
    return fail("extension id", `EXT_ID=${given} is not 32 letters a-p`, "Copy the ID from chrome://extensions (Developer mode on)", "EXT_ID_FORMAT");
  if (given && given !== id)
    return warn("extension id", `Chrome shows ${given}, but this build would be ${id}`,
      `Chrome loaded another folder. Remove it in chrome://extensions and Load unpacked ${extDir}`, "EXT_ID_OTHER_FOLDER");
  const cfgPath = path.join(supportDir(home), "config.json");
  if (fs.existsSync(cfgPath)) {
    let allowed = [];
    try { allowed = JSON.parse(fs.readFileSync(cfgPath, "utf8")).allowed_origins ?? []; } catch {
      return fail("extension id", `${cfgPath} does not parse`, `Fix or delete ${cfgPath}`, "CONFIG_BAD");
    }
    const bad = allowed.filter((o) => !/^chrome-extension:\/\/[a-p]{32}$/.test(o));
    if (bad.length) return fail("extension id", `config.json allowed_origins has bad entries: ${bad.join(", ")}`, `Fix or delete ${cfgPath}`, "CONFIG_BAD");
    if (allowed.length && !allowed.includes(`chrome-extension://${id}`))
      return fail("extension id", `config.json allowed_origins does not list chrome-extension://${id}; the device answers 403 FORBIDDEN`,
        `Add "chrome-extension://${id}" to allowed_origins in ${cfgPath}, or delete that file`, "FORBIDDEN");
  }
  return pass("extension id", `${id}${given ? " (matches Chrome)" : ""}`);
}

/** GET /v2/status on 127.0.0.1:<port>, no Origin (the device accepts that for local tools). */
export async function checkDevice({ port = DEVICE_PORT, timeoutMs = 3000, fetchImpl = fetch } = {}) {
  const url = `http://127.0.0.1:${port}/v2/status`;
  let res, body;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const why = e?.cause?.code ?? e?.name ?? String(e);
    return fail("device port", `nothing answers on 127.0.0.1:${port} (${why})`,
      "Open Ableton Live and drag device/CrateCapture.amxd onto any track; or use make doctor-offline before Live is set up", "OFFLINE");
  }
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok || !body || body.api !== 2)
    return fail("device port", `127.0.0.1:${port} answered HTTP ${res.status}, but not as the Crate Capture v2 device`,
      `Something else holds port ${port}. Find it: lsof -nP -iTCP:${port} -sTCP:LISTEN`, "API_MISMATCH");
  if (body.live === null)
    return warn("device port", `device ${body.device_version} is listening, but Live has not answered for 5 s`, "Close any open dialog in Live; wait for the set to load", "LIVE_BUSY");
  const phone = body.phone?.relay ? `, phone ${body.phone.relay}${Number.isInteger(body.phone.phones) ? ` (${body.phone.phones} phone${body.phone.phones === 1 ? "" : "s"})` : ""}` : "";
  return pass("device port", `device ${body.device_version}, Live at ${body.live.tempo} BPM, bar ${body.live.playhead_bar}${body.live.playing ? ", playing" : ""}${phone}`);
}

/** Phone relay (#154): relay_url in config.json, cloud.json (0600, same relay), the relay answering. Never prints secrets. */
export async function checkRelay({ home = os.homedir(), fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const dir = supportDir(home);
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")) ?? {}; } catch { /* no config: the default relay */ }
  // #180: no relay_url means the Crate Capture relay; "off" turns the phone off.
  const isDefault = cfg.relay_url === undefined || cfg.relay_url === null || cfg.relay_url === "";
  const url = isDefault ? DEFAULT_RELAY_URL : cfg.relay_url;
  if (typeof url === "string" && url.trim().toLowerCase() === "off") return skip("phone relay", 'turned off (config.json relay_url "off")');
  if (typeof url !== "string" || !/^(https:\/\/[^/\s]+|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)\/?$/.test(url))
    return fail("phone relay", `config.json relay_url ${JSON.stringify(url)} is not a relay URL`, 'Remove relay_url from config.json (uses the Crate Capture relay), or set it to "off"', "CONFIG_BAD");
  const base = url.replace(/\/+$/, "");
  const cloudPath = path.join(dir, "cloud.json");
  let paired = "not paired yet (press Pair a phone on the device)";
  if (fs.existsSync(cloudPath)) {
    const mode = fs.statSync(cloudPath).mode & 0o777;
    if (mode !== 0o600) return warn("phone relay", `${cloudPath} is mode ${mode.toString(8)}, not 600`, `chmod 600 "${cloudPath}"`, "CLOUD_MODE");
    let c = null;
    try { c = JSON.parse(fs.readFileSync(cloudPath, "utf8")); } catch { /* reported below */ }
    if (!c?.mac_id || !c?.mac_secret || !c?.k_e2e) return warn("phone relay", `${cloudPath} is incomplete`, "Press Pair a phone on the device (it registers again)", "CLOUD_BAD");
    if (c.relay_url !== base) return warn("phone relay", `cloud.json belongs to ${c.relay_url}, config.json says ${base}`, "Press Pair a phone on the device (it registers this Mac with the new relay)", "CLOUD_OTHER_RELAY");
    paired = `this Mac is registered (${c.mac_name ?? "?"})`;
  }
  try {
    await fetchImpl(`${base}/`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    return warn("phone relay", `${base} does not answer (${e?.cause?.code ?? e?.name ?? e}); ${paired}`, "Check the Mac is online and the URL is right", "RELAY_OFFLINE");
  }
  return pass("phone relay", `${base}${isDefault ? " (default)" : ""} answers; ${paired}`);
}

/** The v1 Python service ran as a launch agent on the same port. Warn while it is installed. */
export function checkV1Service({ home = os.homedir(), platform = process.platform } = {}) {
  if (platform !== "darwin") return skip("v1 service", "not macOS");
  const plist = path.join(home, "Library", "LaunchAgents", `${V1_AGENT}.plist`);
  if (!fs.existsSync(plist)) return pass("v1 service", "not installed");
  return warn("v1 service", `the retired v1 service is still installed (${plist}); it holds port 47823`,
    `launchctl bootout gui/$(id -u)/${V1_AGENT}; rm "${plist}"`, "V1_SERVICE");
}

export function checkApps({ apps = "/Applications", platform = process.platform } = {}) {
  if (platform !== "darwin") return [skip("chrome", "not macOS"), skip("live", "not macOS")];
  const has = (re) => { try { return fs.readdirSync(apps).find((n) => re.test(n)); } catch { return undefined; } };
  const chrome = has(/^Google Chrome\.app$/);
  const live = has(/^Ableton Live 12 Suite\.app$/) ?? has(/^Ableton Live 12.*\.app$/);
  return [
    chrome ? pass("chrome", chrome) : warn("chrome", "Google Chrome.app not found in /Applications", "Install Google Chrome", "NO_CHROME"),
    !live ? warn("live", "Ableton Live 12 not found in /Applications", "Install Ableton Live 12 Suite (Max for Live is included)", "NO_LIVE")
      : /Suite/.test(live) ? pass("live", live)
      : warn("live", `${live}: Max for Live needs Suite (or the Max for Live add-on)`, "Use Live 12 Suite", "NO_M4L"),
  ];
}

export async function runDoctor({ port = DEVICE_PORT, extId = "", skipLive = false, extDir = EXT_DIR, repo = REPO, home = os.homedir(), fetchImpl } = {}) {
  const checks = [
    checkNode(),
    ...checkApps(),
    checkExtensionBuild(extDir),
    checkDeviceFiles(repo),
    checkExtensionId({ extDir, given: extId, home }),
    checkV1Service({ home }),
    await checkRelay({ home, ...(fetchImpl ? { fetchImpl } : {}) }),
    skipLive ? skip("device port", "skipped (doctor-offline)") : await checkDevice({ port, fetchImpl }),
  ];
  return { ok: !checks.some((c) => c.status === "FAIL"), checks };
}

export function format({ ok, checks }) {
  const lines = checks.map((c) => `${c.status.padEnd(4)}  ${c.name.padEnd(16)} ${c.detail}${c.code ? `  [${c.code}]` : ""}${c.fix ? `\n      fix: ${c.fix}` : ""}`);
  lines.push("", ok ? "DOCTOR OK" : "DOCTOR FAILED (see SETUP.md, Troubleshooting, by the [CODE] above)");
  return lines.join("\n");
}

const isMain = (() => { try { return path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const r = await runDoctor({
    port: Number(opt("--port") ?? process.env.CRATE_PORT ?? DEVICE_PORT),
    extId: (opt("--ext-id") ?? process.env.EXT_ID ?? "").trim(),
    skipLive: a.includes("--skip-live") || process.env.DOCTOR_SKIP_LIVE === "1",
  });
  console.log(a.includes("--json") ? JSON.stringify(r, null, 2) : format(r));
  process.exit(r.ok ? 0 : 1);
}
