// Non-WAV input (m4a, caf, mp3, aiff) -> 24-bit WAV with macOS's built-in /usr/bin/afconvert (relay.md §7 seam 3).
import { execFile } from "node:child_process";
import fs from "node:fs/promises";

export const AFCONVERT = "/usr/bin/afconvert";

export function isWav(buf) {
  return buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE";
}

export class ConvertError extends Error {
  constructor(message) { super(message); this.code = "BAD_AUDIO"; }
}

// Converts src to dst (WAV, little-endian 24-bit int). Resolves dst; rejects ConvertError.
export function convertToWav(src, dst, { bin = AFCONVERT, timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, ["-f", "WAVE", "-d", "LEI24", src, dst], { timeout: timeoutMs }, async (err, _out, stderr) => {
      if (err) {
        await fs.rm(dst, { force: true }).catch(() => {});
        reject(new ConvertError(`afconvert failed: ${String(stderr || err.message).trim().slice(0, 200)}`));
        return;
      }
      resolve(dst);
    });
  });
}
