// v2 device brain: lom bridge + ingest + HTTP server + status poll. node_main.mjs calls startInMax().
// createDevice() is also what test/fake_device.mjs runs against FakeLive, so the extension's e2e tests hit
// the real server, ingest and lom.js code.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLomBridge } from "./lombridge.mjs";
import { createIngest, barOf } from "./ingest.mjs";
import { createDropServer, DEFAULT_PORT } from "./server.mjs";
import { createRelay, defaultMacName } from "./relay.mjs";
import { createPairPage } from "./pair.mjs";
import { createReporter, createReportPage } from "./report.mjs";
import { createUpdateChecker } from "./update.mjs";
import { ensureHelperToken } from "./helper_token.mjs";

export const DEVICE_VERSION = "2.3.0";   // scripts/release/build.mjs rewrites this line in the zip's copy
// The Crate Capture relay (#180): the phone works with no setup. config.json "relay_url" overrides it, "off" disables it.
export const DEFAULT_RELAY_URL = "https://crate-drop.ncllc.workers.dev";

export function supportDir(home = os.homedir()) { return path.join(home, "Library", "Application Support", "CrateCapture"); }
export function defaultRoot(home = os.homedir()) { return path.join(home, "Music", "crate-capture"); }

/** relay_url from config.json: missing or empty -> DEFAULT_RELAY_URL; "off" -> null (phone disabled);
 *  an http(s) URL -> that URL; anything else -> null (doctor reports it as CONFIG_BAD). */
export function relayUrlOf(v) {
  if (v === undefined || v === null || v === "") return DEFAULT_RELAY_URL;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.toLowerCase() === "off") return null;
  return /^https?:\/\/[^\s]+$/.test(s) ? s : null;
}

export function readConfig(dir = supportDir()) {
  let c;
  try { c = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")); } catch { c = null; }
  if (!c || typeof c !== "object" || Array.isArray(c)) return { allowed_origins: [], relay_url: DEFAULT_RELAY_URL, update_check: true };
  return {
    allowed_origins: Array.isArray(c.allowed_origins) ? c.allowed_origins.filter((o) => typeof o === "string") : [],
    relay_url: relayUrlOf(c.relay_url),
    // "Update available" (#193): on unless config.json says update_check: false
    update_check: c.update_check !== false,
  };
}

export function createDevice({
  root = defaultRoot(), port = DEFAULT_PORT, lomSend, lomAbort = () => {}, log = () => {}, allowedOrigins = readConfig().allowed_origins,
  statusPollMs = 1000, ingestOpts = {}, onState = () => {}, onSong = () => {},
  // phone relay (contracts/relay-v1.md): relay_url from config.json; cloud.json lives in cloudDir
  relayUrl = null, cloudDir = supportDir(), relayOpts = {}, onRelay = () => {}, onPhonePaired = () => {},
  // "Report a problem" (#183): device.log's tail goes into the report; reportOpts are for tests
  logFile = null, reportOpts = {},
  // "Update available" (#193): off unless asked (tests never reach GitHub); startInMax turns it on per config.json
  updateOpts = { enabled: false }, onUpdate = () => {},
  // Mac Capture (#203): the per-install helper token (helper_token.mjs); null = the helper path is off
  helperToken = null,
}) {
  const lom = createLomBridge(lomSend, { log, abort: lomAbort });
  let song = null, songAt = 0, pollTimer = null, polling = false, relay = null, reporter = null, macName = null;
  const ingest = createIngest({ root, lom, log, onState: (e) => { onState(e); relay?.onIngestState(e); reporter?.onIngestState(e); }, ...ingestOpts });
  relay = createRelay({ relayUrl, dir: cloudDir, ingest, incomingDir: path.join(root, "incoming"), log, deviceVersion: DEVICE_VERSION,
    onStatus: onRelay, onPaired: onPhonePaired, ...relayOpts });
  const pairPage = createPairPage({ relay, log });
  reporter = createReporter({ relayUrl, logFile, deviceVersion: DEVICE_VERSION, getStatus: () => status(),
    extraSecrets: () => [macName ??= defaultMacName()], ...reportOpts });
  const reportPage = createReportPage({ reporter, log });
  const updater = createUpdateChecker({ currentVersion: DEVICE_VERSION, log, onChange: onUpdate, ...updateOpts });
  const status = () => ({
    api: 2, device_version: DEVICE_VERSION,
    live: song ? { tempo: song.tempo, sig: song.sig, playing: song.playing, song_beats: song.song_beats,
      playhead_bar: Number.isFinite(song.song_beats) ? barOf(song.song_beats, song.sig) : null,
      ...(typeof song.arranger_visible === "boolean" ? { arranger_visible: song.arranger_visible } : {}) } : null,
    busy: ingest.busy(),
    phone: (() => {
      const r = relay.status();
      return { enabled: r.relay !== "not_set_up", folder: null, watching: r.connected, waiting: ingest.waiting().filter((w) => w.source === "phone").length,
        relay: r.relay, phones: r.phones };
    })(),
    update: updater.status(),
  });
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const r = await lom.exec({ id: `poll.${Date.now()}`, mode: "status", ops: [["song_status"]] }, 3000);
      if (r.song && !r.timed_out) { song = r.song; songAt = Date.now(); onSong(song); }
      else if (Date.now() - songAt > 5000) { song = null; onSong(null); }
    } finally { polling = false; }
  }
  const server = createDropServer({ ingest, getStatus: status, port, allowedOrigins, incomingDir: path.join(root, "incoming"), log, pairPage, reportPage, helperToken });
  return {
    lom, ingest, server, status, relay, pairPage, reporter, reportPage, updater,
    pairUrl: () => `http://127.0.0.1:${server.port}/pair`,
    reportUrl: () => `http://127.0.0.1:${server.port}/report`,
    onLomResult: (json) => lom.onResult(json),
    async start() {
      const p = await server.listen();
      if (statusPollMs > 0) { poll(); pollTimer = setInterval(poll, statusPollMs); }
      relay.start();
      updater.start();
      return p;
    },
    poll,
    async stop() { clearInterval(pollTimer); relay.stop(); updater.stop(); await server.close(); },
  };
}

export async function startInMax() {
  const Max = (await import("max-api")).default;
  // device.log (rotated at 1 MB) next to drops, so a human or their Claude can read what happened.
  const logDir = path.join(os.homedir(), "Library", "Application Support", "CrateCapture");
  const logFile = path.join(logDir, "device.log");
  const toFile = (line) => {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1e6) fs.renameSync(logFile, logFile + ".1");
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch { /* logging must never break the device */ }
  };
  const post = (level, msg) => { toFile(`${level} ${msg}`); if (level !== "DEBUG") Max.post(`[crate-capture ${level}] ${msg}`); };
  process.on("uncaughtException", (e) => { post("ERROR", `uncaught: ${e?.stack ?? e}`); });
  process.on("unhandledRejection", (e) => { post("ERROR", `unhandled rejection: ${e?.stack ?? e}`); });
  const ui = await import("./ui.mjs");
  const panel = ui.createPanel((widget, text) => Max.outlet("ui", widget, text));
  let dev = null;
  // CRATE_CAPTURE_PORT: only for the release zip check (scripts/release/check_zip.mjs, test ports); Max never sets it.
  const envPort = Number(process.env.CRATE_CAPTURE_PORT);
  const config = readConfig();
  // Mac Capture's per-install secret (#203); without it only the extension and the phone can send
  let helperToken = null;
  try { helperToken = ensureHelperToken(logDir); } catch (e) { post("WARN", `helper token: ${e.message} (Mac Capture can't send)`); }
  dev = createDevice({
    helperToken,
    ...(Number.isInteger(envPort) && envPort > 1024 && envPort < 65536 ? { port: envPort } : {}),
    relayUrl: config.relay_url, logFile,
    updateOpts: { enabled: config.update_check, cacheFile: path.join(logDir, "update.json") },
    onUpdate: (u) => panel.onUpdate(u),
    lomSend: (json) => Max.outlet("exec", json), lomAbort: (id) => Max.outlet("abort", id), log: post,
    onState: (e) => { panel.onState(e); if (dev) panel.onWaiting(dev.ingest.waiting().length); },
    onSong: (s) => panel.onSong(s),
    onRelay: (r) => panel.onRelay(r), onPhonePaired: (name) => panel.onPhonePaired(name),
  });
  panel.onRelay(dev.relay.status());
  Max.addHandler("/lom/result", (...a) => dev.onLomResult(a.join(" ")));
  Max.addHandler("/lom/log", (...a) => toFile(`LOM ${a.join(" ")}`));
  // Drop in: phone drops held here get their final ack through ingest's onState -> relay.onIngestState
  Max.addHandler("drop_in", () => { for (const w of dev.ingest.waiting()) dev.ingest.dropIn(w.id); panel.onWaiting(0); });
  // "Pair a phone": the local pairing page in the default browser
  Max.addHandler("pair", () => {
    execFile("/usr/bin/open", [dev.pairUrl()], (e) => { if (e) post("ERROR", `open /pair: ${e.message}`); });
  });
  // "Report a problem": the local report page (report.mjs) in the default browser
  Max.addHandler("report", () => {
    execFile("/usr/bin/open", [dev.reportUrl()], (e) => { if (e) post("ERROR", `open /report: ${e.message}`); });
  });
  try {
    const port = await dev.start();
    post("INFO", `device ${DEVICE_VERSION} listening on 127.0.0.1:${port} (node ${process.version}, relay ${dev.relay.status().relay})`);
    panel.onListening(port);
    // Startup probe: lom.js answers a bad request with BAD_JSON, so device.log shows whether it is alive.
    setTimeout(() => { toFile("PROBE exec not-json"); Max.outlet("exec", "not-json"); }, 1500);
  } catch (e) {
    post("ERROR", e.message);
    panel.onPortInUse(e.code === "PORT_IN_USE" ? e.message : `Couldn't start: ${e.message}`);
  }
  const bye = async () => { await dev.stop(); process.exit(0); };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
}
