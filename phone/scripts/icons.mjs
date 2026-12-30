// Draws the app icons (amber record button on the dark chassis) as PNGs with no dependencies.
// Run: node scripts/icons.mjs  → public/icon-{180,192,512}.png, public/icon-maskable-512.png
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
const mix = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * Math.max(0, Math.min(1, t))));
const BG = [0x14, 0x16, 0x1a], RING = [0x30, 0x34, 0x3c], BTN = [0x2b, 0x2f, 0x37], AMBER = [0xff, 0xb2, 0x1e];

function icon(size, safe) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  const c = size / 2, s = safe ? 0.8 : 1;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c) / (size / 2) / s;
      let px = BG;
      px = mix(px, RING, (0.82 - d) * size / 2);           // outer ring
      px = mix(px, BTN, (0.76 - d) * size / 2);            // button face
      px = mix(px, mix(BTN, AMBER, 0.35), (0.42 - d) * size / 6); // glow
      px = mix(px, AMBER, (0.3 - d) * size / 2);           // amber dot
      raw.set(px, y * (size * 3 + 1) + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const out = new URL('../public/', import.meta.url);
for (const n of [180, 192, 512]) writeFileSync(new URL(`icon-${n}.png`, out), icon(n, false));
writeFileSync(new URL('icon-maskable-512.png', out), icon(512, true));
console.log('icons written');
