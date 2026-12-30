// qr.mjs against known vectors: Reed–Solomon (ISO 18004 / Thonky "HELLO WORLD" 1-M), format and version bits,
// and whole matrices (mask choice included) made by macOS CoreImage's CIQRCodeGenerator at level M.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { qrMatrix, qrSvg, rsEncode, formatBits, versionBits, dataCodewords, QrTooLongError } from "../../src/node/qr.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const VECTORS = JSON.parse(fs.readFileSync(path.join(here, "qr_vectors.json"), "utf8")).vectors;

test("Reed–Solomon: HELLO WORLD 1-M data codewords -> the 10 published EC codewords", () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(rsEncode(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test("format bits (level M) and version bits match the ISO tables", () => {
  assert.equal(formatBits(0).toString(2).padStart(15, "0"), "101010000010010");
  assert.equal(formatBits(5).toString(2).padStart(15, "0"), "100000011001110");
  assert.equal(formatBits(7).toString(2).padStart(15, "0"), "100101010100000");
  assert.equal(versionBits(7).toString(2).padStart(18, "0"), "000111110010010100");
  assert.equal(versionBits(10).toString(2).padStart(18, "0"), "001010010011010011");
});

test("byte mode: header, terminator and 0xEC/0x11 padding", () => {
  const cw = dataCodewords([...Buffer.from("hi")], 1);
  assert.equal(cw.length, 16);
  assert.deepEqual(cw.slice(0, 4), [0x40, 0x26, 0x86, 0x90]);
  assert.deepEqual(cw.slice(4, 8), [0xec, 0x11, 0xec, 0x11]);
  assert.equal(dataCodewords(new Array(15).fill(65), 1), null, "15 bytes do not fit 1-M");
});

for (const v of VECTORS) {
  test(`matches CoreImage bit for bit: ${v.size}x${v.size} ${JSON.stringify(v.text.slice(0, 40))}`, () => {
    const q = qrMatrix(v.text);
    assert.equal(q.size, v.size);
    const rows = q.modules.map((r) => r.map((b) => (b ? "1" : "0")).join(""));
    const bad = rows.map((r, y) => (r === v.rows[y] ? null : y)).filter((y) => y !== null);
    assert.deepEqual(bad, [], `rows differ (mask ${q.mask}, version ${q.version})`);
  });
}

test("versions 1–10 only: 213 bytes fit, 214 throw QR_TOO_LONG", () => {
  assert.equal(qrMatrix("a".repeat(213)).version, 10);
  assert.throws(() => qrMatrix("a".repeat(214)), (e) => e instanceof QrTooLongError && e.code === "QR_TOO_LONG");
});

test("qrSvg: a square svg with a quiet zone and one path", () => {
  const s = qrSvg("hello", { border: 4, scale: 2 });
  assert.match(s, /^<svg [^>]*viewBox="0 0 29 29"[^>]*width="58"/);
  assert.equal((s.match(/<path /g) ?? []).length, 1);
});
