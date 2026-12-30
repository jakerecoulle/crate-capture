// Shared by `make setup` and `make doctor` (#127). Node built-ins only: this runs before `npm ci`.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const EXT_DIR = path.join(REPO, "extension", ".output", "chrome-mv3");
export const AMXD = path.join(REPO, "device", "CrateCapture.amxd");
export const DEVICE_PORT = 47823;
export const MIN_NODE = [22, 12];
export const EXT_ID_RE = /^[a-p]{32}$/;
// Same value as device/src/node/device.mjs DEFAULT_RELAY_URL (a test keeps them equal).
export const DEFAULT_RELAY_URL = "https://crate-drop.ncllc.workers.dev";

/** The id Chrome gives an unpacked extension with no manifest key: SHA-256 of its real path, first 32 hex
 *  digits, each mapped 0-f to a-p (same rule as extension/tests/e2e/ext-id.ts). */
export function unpackedId(dir) {
  const hex = createHash("sha256").update(fs.realpathSync(dir)).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

export function nodeOk(version = process.versions.node) {
  const [maj, min] = version.split(".").map(Number);
  return maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
}

export function supportDir(home = os.homedir()) {
  return path.join(home, "Library", "Application Support", "CrateCapture");
}

/** The text `make setup` ends with: what the human does next, with this clone's real paths. */
export function nextSteps(extDir = EXT_DIR, amxd = AMXD) {
  const id = fs.existsSync(extDir) ? unpackedId(extDir) : "(build missing)";
  return [
    "",
    "SETUP OK. Two things only a human can do:",
    "",
    "  1. Chrome: open chrome://extensions, turn on Developer mode, click Load unpacked, and pick:",
    `       ${extDir}`,
    `     Expected extension id: ${id}`,
    "",
    "  2. Ableton Live 12 Suite: drag this file from Finder onto any audio track (or the Master track):",
    `       ${amxd}`,
    '     The device panel should say "Live is listening · <tempo> BPM · bar <n>".',
    "     Drag it from this folder; do not move or copy it: it loads node_main.mjs and lom.js from next to itself.",
    "",
    "Then run: make doctor",
    "",
  ].join("\n");
}
