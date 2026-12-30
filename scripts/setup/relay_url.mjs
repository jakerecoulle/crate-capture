// `make setup RELAY_URL=…` (#154): writes relay_url into ~/Library/Application Support/CrateCapture/config.json,
// keeping the file's other keys. `make setup` without RELAY_URL never calls this, so the phone stays "not set up".
//   node scripts/setup/relay_url.mjs <url>        (use "none" to remove it)
// Node built-ins only. Never touches Ableton's folders.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { supportDir } from "./lib.mjs";

/** https://<host>[/], or http on 127.0.0.1/localhost for a local relay (wrangler dev). Returns the normalized URL or null. */
export function normalizeRelayUrl(s) {
  let u;
  try { u = new URL(String(s).trim()); } catch { return null; }
  const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  if (!(u.protocol === "https:" || (u.protocol === "http:" && local))) return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  return `${u.protocol}//${u.host}`;
}

export function writeRelayUrl(url, dir = supportDir()) {
  const file = path.join(dir, "config.json");
  let cfg = {};
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error(`${file} does not parse; fix or delete it first`); }
  }
  if (url === null) delete cfg.relay_url; else cfg.relay_url = url;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return file;
}

const isMain = (() => { try { return path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  const arg = (process.argv[2] ?? "").trim();
  if (arg === "none") { console.log(`relay_url removed from ${writeRelayUrl(null)}: Phone: not set up`); process.exit(0); }
  const url = normalizeRelayUrl(arg);
  if (!url) {
    console.error(`FAIL relay: "${arg}" is not a relay URL. Use https://<name>.workers.dev (no path), e.g. make setup RELAY_URL=https://crate-drop.ncllc.workers.dev`);
    process.exit(1);
  }
  console.log(`relay_url ${url} written to ${writeRelayUrl(url)}. Remove and re-add the device in Live, then press Pair a phone.`);
}
