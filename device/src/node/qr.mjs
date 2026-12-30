// Tiny QR code encoder (ISO/IEC 18004), zero dependencies: byte mode, error correction level M, versions 1–10.
// Enough for the pairing URL (<relay_url>/p#c=…&k=…&m=…, about 120 bytes -> version 7 or 8).
//   qrMatrix(text, {mask?}) -> {version, mask, size, modules: boolean[][] (row-major, true = dark)}
//   qrSvg(text, {border = 4, scale = 8}) -> an <svg> string (dark modules as one path)
// Throws QrTooLongError when the text does not fit in version 10-M (213 bytes).

// ECC M per version: [ec codewords per block, [blocks, data codewords per block], ...]
const BLOCKS_M = [null,
  [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]],
  [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]],
];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
export const MAX_VERSION = 10;
const ECL_M_BITS = 0; // format bits: L=1, M=0, Q=3, H=2

export class QrTooLongError extends Error {
  constructor(n) { super(`QR: ${n} bytes do not fit in version ${MAX_VERSION}-M`); this.code = "QR_TOO_LONG"; }
}

// ---- GF(256), polynomial 0x11d ----
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const gmul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

// Generator polynomial of degree d, coefficients highest first without the leading 1.
function generator(d) {
  let g = [1];
  for (let i = 0; i < d; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) { next[j] ^= g[j]; next[j + 1] ^= gmul(g[j], EXP[i]); }
    g = next;
  }
  return g.slice(1);
}

/** Reed–Solomon EC codewords for one block. */
export function rsEncode(data, ecLen) {
  const gen = generator(ecLen);
  const rem = new Array(ecLen).fill(0);
  for (const b of data) {
    const f = b ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < ecLen; i++) rem[i] ^= gmul(gen[i], f);
  }
  return rem;
}

export function dataCapacity(version) {
  const [, ...groups] = BLOCKS_M[version];
  return groups.reduce((s, [n, k]) => s + n * k, 0);
}

/** Byte-mode data codewords (mode, count, data, terminator, pad) for a version. */
export function dataCodewords(bytes, version) {
  const cap = dataCapacity(version);
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  put(0b0100, 4);
  put(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  if (bits.length > cap * 8) return null;
  put(0, Math.min(4, cap * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let p = 0; out.length < cap; p ^= 1) out.push(p ? 0x11 : 0xec);
  return out;
}

/** Split into blocks, add EC, interleave. */
export function finalCodewords(data, version) {
  const [ec, ...groups] = BLOCKS_M[version];
  const blocks = [];
  let at = 0;
  for (const [n, k] of groups) for (let b = 0; b < n; b++) { const d = data.slice(at, at + k); at += k; blocks.push({ d, e: rsEncode(d, ec) }); }
  const out = [];
  const maxK = Math.max(...blocks.map((b) => b.d.length));
  for (let i = 0; i < maxK; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < ec; i++) for (const b of blocks) out.push(b.e[i]);
  return out;
}

/** 15 format bits (ECC M) with the 0x5412 mask. */
export function formatBits(mask) {
  const data = (ECL_M_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
}

/** 18 version bits (versions >= 7). */
export function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | (rem & 0xfff);
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function baseGrid(version) {
  const size = version * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => { m[y][x] = dark; fn[y][x] = true; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const al = ALIGN[version], last = al.length - 1;
  for (let i = 0; i < al.length; i++) for (let j = 0; j < al.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  // reserve format areas (filled per mask) and the dark module
  for (let i = 0; i < 9; i++) { fn[8][i] = fn[i][8] = true; }
  for (let i = 0; i < 8; i++) { fn[8][size - 1 - i] = fn[size - 1 - i][8] = true; }
  set(8, size - 8, true);
  if (version >= 7) {
    const v = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((v >>> i) & 1) === 1, a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, bit); set(b, a, bit);
    }
  }
  return { size, m, fn };
}

function drawFormat(m, size, mask) {
  const bits = formatBits(mask);
  const bit = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
  m[7][8] = bit(6); m[8][8] = bit(7); m[8][7] = bit(8);
  for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
  for (let i = 0; i < 8; i++) m[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i++) m[size - 15 + i][8] = bit(i);
  m[size - 8][8] = true;
}

function placeData(m, fn, size, codewords) {
  let i = 0;
  const total = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let v = 0; v < size; v++) {
      const y = upward ? size - 1 - v : v;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (fn[y][x]) continue;
        m[y][x] = i < total ? ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1 : false;
        i++;
      }
    }
  }
}

/** Penalty score (N1 = 3, N2 = 3, N3 = 40, N4 = 10). */
export function penalty(m) {
  const size = m.length;
  let score = 0;
  const lines = [];
  for (let y = 0; y < size; y++) lines.push(m[y]);
  for (let x = 0; x < size; x++) lines.push(m.map((r) => r[x]));
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    // 1:1:3:1:1 finder-like with 4 light modules on either side
    const s = line.map((b) => (b ? "1" : "0")).join("");
    for (const pat of ["10111010000", "00001011101"]) {
      let k = s.indexOf(pat);
      while (k !== -1) { score += 40; k = s.indexOf(pat, k + 1); }
    }
  }
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
    const c = m[y][x];
    if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3;
  }
  let dark = 0;
  for (const r of m) for (const b of r) if (b) dark++;
  score += 10 * Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5);
  return score;
}

export function qrMatrix(text, { mask } = {}) {
  const bytes = [...Buffer.from(String(text), "utf8")];
  let version = 1, data = null;
  for (; version <= MAX_VERSION; version++) if ((data = dataCodewords(bytes, version))) break;
  if (!data) throw new QrTooLongError(bytes.length);
  const cw = finalCodewords(data, version);
  const { size, m: base, fn } = baseGrid(version);
  placeData(base, fn, size, cw);
  const withMask = (k) => {
    const m = base.map((r) => r.slice());
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && MASKS[k](x, y)) m[y][x] = !m[y][x];
    drawFormat(m, size, k);
    return m;
  };
  let best = null;
  for (let k = 0; k < 8; k++) {
    if (mask !== undefined && k !== mask) continue;
    const m = withMask(k);
    const p = mask !== undefined ? 0 : penalty(m);
    if (!best || p < best.p) best = { k, m, p };
  }
  return { version, mask: best.k, size, modules: best.m };
}

export function qrSvg(text, { border = 4, scale = 8 } = {}) {
  const { size, modules } = qrMatrix(text);
  const n = size + border * 2;
  let d = "";
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y][x]) d += `M${x + border} ${y + border}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${n * scale}" height="${n * scale}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${n}" height="${n}" fill="#ECE9E2"/><path d="${d}" fill="#14161A"/></svg>`;
}
