// Per-install secret for native helpers (#203, contracts/drop-v2.md "Native helper"). The device writes
// <support dir>/helper-token (0600, 64 hex chars) at start; Mac Capture reads it and sends it as
// X-Crate-Helper-Token with no Origin. A browser page can't read the file and can't send the header
// without a CORS preflight, which the device never grants for it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const HELPER_TOKEN_FILE = "helper-token";
export const HELPER_HEADER = "x-crate-helper-token";
const TOKEN_RE = /^[0-9a-f]{64}$/;

/** Read the token in dir, or create it. Fixes wider permissions to 0600. Returns the token string. */
export function ensureHelperToken(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, HELPER_TOKEN_FILE);
  for (let tries = 0; tries < 2; tries++) {
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) throw new Error(`${HELPER_TOKEN_FILE} is not a regular file`);
      const t = fs.readFileSync(file, "utf8").trim();
      if (TOKEN_RE.test(t)) {
        if ((st.mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
        return t;
      }
      fs.rmSync(file, { force: true });   // damaged: make a new one
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    const t = crypto.randomBytes(32).toString("hex");
    try {
      fs.writeFileSync(file, t + "\n", { mode: 0o600, flag: "wx" });
      return t;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;   // another device instance won the race: read theirs
    }
  }
  throw new Error(`could not create ${HELPER_TOKEN_FILE}`);
}

/** Constant-time compare of the header value with the token. */
export function tokenMatches(sent, token) {
  if (typeof sent !== "string" || typeof token !== "string" || !TOKEN_RE.test(token)) return false;
  const a = Buffer.from(sent.trim()), b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
