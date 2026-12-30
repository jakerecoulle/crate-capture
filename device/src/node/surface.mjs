// --surface mode (#181 spike): the same engine as the Max device (server, ingest, trim, relay), started as a child
// process by the CrateCapture Live control surface (surface/CrateCapture). The Python surface replaces lom.js:
// insert ops go over a localhost TCP socket instead of the Max outlet.
//
// Wire format: one JSON object per line (UTF-8, "\n"), both ways. The Python side listens on 127.0.0.1 and passes
// the port as `--surface <port>` and a one-time token in the CRATE_SURFACE_TOKEN env var (never on argv).
//   Node -> Python: {t:"hello", token, node, pid, version}   first line, always
//                   {t:"exec", req}                           one lom request (same JSON lom.js takes)
//                   {t:"abort", id}                           Node gave up on a request (lom.js "abort <id>")
//                   {t:"listening", port} | {t:"error", message}
//   Python -> Node: {t:"result", res}                         one lom result (same JSON lom.js answers)
//                   {t:"pair"} | {t:"drop_in"}                the device's two buttons
// When the socket closes (Live quit, the surface was unselected, or Live crashed) the engine stops and exits.
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createDevice, readConfig, supportDir, DEVICE_VERSION } from "./device.mjs";

export function parseSurfaceArgs(argv) {
  const o = { surfacePort: null, port: undefined, root: undefined, relay: true, logFile: undefined, configDir: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === "--surface") { o.surfacePort = Number(v); i++; }
    else if (a === "--port") { o.port = Number(v); i++; }
    else if (a === "--root") { o.root = v; i++; }
    else if (a === "--log-file") { o.logFile = v; i++; }
    else if (a === "--config-dir") { o.configDir = v; i++; }   // tests: an empty dir instead of the user's
    else if (a === "--no-relay") { o.relay = false; }
  }
  if (!Number.isInteger(o.surfacePort) || o.surfacePort <= 0 || o.surfacePort > 65535) throw new Error("--surface <port> is required");
  return o;
}

// Splits a byte stream into JSON lines; bad lines go to onBad (never throw into the socket handler).
export function lineReader(onMsg, onBad = () => {}) {
  let buf = "";
  return (chunk) => {
    buf += chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch { onBad(line); continue; }
      onMsg(m);
    }
    if (buf.length > 8e6) { onBad(buf.slice(0, 80)); buf = ""; }
  };
}

function fileLogger(logFile) {
  return (line) => {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1e6) fs.renameSync(logFile, logFile + ".1");
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch { /* logging must never break the engine */ }
  };
}

export async function startSurface(argv = process.argv.slice(2), { env = process.env, exit = (c) => process.exit(c) } = {}) {
  const o = parseSurfaceArgs(argv);
  const cfgDir = o.configDir ?? supportDir();
  const toFile = fileLogger(o.logFile ?? path.join(cfgDir, "surface.log"));
  const log = (level, msg) => toFile(`${level} ${msg}`);
  process.on("uncaughtException", (e) => log("ERROR", `uncaught: ${e?.stack ?? e}`));
  process.on("unhandledRejection", (e) => log("ERROR", `unhandled rejection: ${e?.stack ?? e}`));

  const sock = net.createConnection({ host: "127.0.0.1", port: o.surfacePort });
  sock.setNoDelay(true);
  const send = (m) => { if (!sock.destroyed) sock.write(JSON.stringify(m) + "\n"); };
  await new Promise((resolve, reject) => { sock.once("connect", resolve); sock.once("error", reject); });
  send({ t: "hello", token: env.CRATE_SURFACE_TOKEN ?? "", node: process.version, pid: process.pid, version: DEVICE_VERSION });

  const cfg = readConfig(cfgDir);
  const dev = createDevice({
    ...(o.port !== undefined ? { port: o.port } : {}), ...(o.root ? { root: o.root } : {}),
    relayUrl: o.relay ? cfg.relay_url : null, cloudDir: cfgDir, allowedOrigins: cfg.allowed_origins, log,
    lomSend: (json) => send({ t: "exec", req: JSON.parse(json) }),
    lomAbort: (id) => send({ t: "abort", id }),
  });
  let stopping = false;
  const bye = async (why) => {
    if (stopping) return; stopping = true;
    log("INFO", `surface engine stopping: ${why}`);
    try { await dev.stop(); } catch { /* best effort */ }
    sock.destroy();
    exit(0);
  };
  sock.on("data", lineReader((m) => {
    if (m.t === "result") dev.onLomResult(m.res);
    else if (m.t === "drop_in") { for (const w of dev.ingest.waiting()) dev.ingest.dropIn(w.id); }
    else if (m.t === "pair") execFile("/usr/bin/open", [dev.pairUrl()], (e) => { if (e) log("ERROR", `open /pair: ${e.message}`); });
  }, (bad) => log("WARN", `bad line from surface: ${bad.slice(0, 80)}`)));
  sock.on("close", () => bye("socket closed"));
  sock.on("error", (e) => log("ERROR", `socket: ${e.message}`));
  process.on("SIGTERM", () => bye("SIGTERM"));
  process.on("SIGINT", () => bye("SIGINT"));
  try {
    const port = await dev.start();
    log("INFO", `surface engine ${DEVICE_VERSION} listening on 127.0.0.1:${port} (node ${process.version})`);
    send({ t: "listening", port });
  } catch (e) {
    log("ERROR", e.message);
    send({ t: "error", code: e.code ?? "START_FAILED", message: e.message });
  }
  return { dev, sock, bye };
}
