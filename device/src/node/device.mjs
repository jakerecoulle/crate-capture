// v2 device brain: lom bridge + ingest + HTTP server + status poll. node_main.mjs calls startInMax().
// createDevice() is also what test/fake_device.mjs runs against FakeLive, so the extension's e2e tests hit
// the real server, ingest and lom.js code.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLomBridge } from "./lombridge.mjs";
import { createIngest, barOf } from "./ingest.mjs";
import { createDropServer, DEFAULT_PORT } from "./server.mjs";

export const DEVICE_VERSION = "2.0.0";

export function supportDir(home = os.homedir()) { return path.join(home, "Library", "Application Support", "CrateCapture"); }
export function defaultRoot(home = os.homedir()) { return path.join(home, "Music", "crate-capture"); }

export function readConfig(dir = supportDir()) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
    return { allowed_origins: Array.isArray(c.allowed_origins) ? c.allowed_origins.filter((o) => typeof o === "string") : [] };
  } catch { return { allowed_origins: [] }; }
}

export function createDevice({
  root = defaultRoot(), port = DEFAULT_PORT, lomSend, lomAbort = () => {}, log = () => {}, allowedOrigins = readConfig().allowed_origins,
  statusPollMs = 1000, ingestOpts = {}, onState = () => {}, onSong = () => {},
}) {
  const lom = createLomBridge(lomSend, { log, abort: lomAbort });
  let song = null, songAt = 0, pollTimer = null, polling = false;
  const ingest = createIngest({ root, lom, log, onState, ...ingestOpts });
  const status = () => ({
    api: 2, device_version: DEVICE_VERSION,
    live: song ? { tempo: song.tempo, sig: song.sig, playing: song.playing, song_beats: song.song_beats,
      playhead_bar: Number.isFinite(song.song_beats) ? barOf(song.song_beats, song.sig) : null,
      ...(typeof song.arranger_visible === "boolean" ? { arranger_visible: song.arranger_visible } : {}) } : null,
    busy: ingest.busy(),
    phone: { enabled: false, folder: null, watching: false, waiting: 0 },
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
  const server = createDropServer({ ingest, getStatus: status, port, allowedOrigins, incomingDir: path.join(root, "incoming"), log });
  return {
    lom, ingest, server, status,
    onLomResult: (json) => lom.onResult(json),
    async start() {
      const p = await server.listen();
      if (statusPollMs > 0) { poll(); pollTimer = setInterval(poll, statusPollMs); }
      return p;
    },
    poll,
    async stop() { clearInterval(pollTimer); await server.close(); },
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
  dev = createDevice({
    lomSend: (json) => Max.outlet("exec", json), lomAbort: (id) => Max.outlet("abort", id), log: post,
    onState: (e) => { panel.onState(e); if (dev) panel.onWaiting(dev.ingest.waiting().length); },
    onSong: (s) => panel.onSong(s),
  });
  panel.render();
  Max.addHandler("/lom/result", (...a) => dev.onLomResult(a.join(" ")));
  Max.addHandler("/lom/log", (...a) => toFile(`LOM ${a.join(" ")}`));
  Max.addHandler("drop_in", () => { for (const w of dev.ingest.waiting()) dev.ingest.dropIn(w.id); panel.onWaiting(0); });
  try {
    const port = await dev.start();
    post("INFO", `device ${DEVICE_VERSION} listening on 127.0.0.1:${port}`);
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
