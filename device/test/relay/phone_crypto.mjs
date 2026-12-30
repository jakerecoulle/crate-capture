// The phone's side of contracts/relay-v1.md "Encryption", written from the contract with WebCrypto (crypto.subtle),
// the API the PWA uses, independently of relay.mjs. Tests encrypt here and decrypt in relay.mjs.
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const b64u = (u8) => Buffer.from(u8).toString("base64url");
export const CHUNK = 1024 * 1024;

export function newKey() { return b64u(globalThis.crypto.getRandomValues(new Uint8Array(32))); }

async function importKey(kB64u) {
  return subtle.importKey("raw", Buffer.from(kB64u, "base64url"), { name: "AES-GCM" }, false, ["encrypt"]);
}

/** UUIDv7 as the phone makes it. */
export function uuidv7(ms = Date.now()) {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const t = BigInt(ms);
  for (let i = 0; i < 6; i++) b[i] = Number((t >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Buffer.from(b).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** -> {drop_id, meta (the X-Meta string), chunks: Buffer[]} */
export async function encryptDrop(kB64u, audio, { title = "Voice memo", mime = "audio/wav", created_at = new Date().toISOString(), drop_id = uuidv7() } = {}) {
  const key = await importKey(kB64u);
  const n = Math.max(1, Math.ceil(audio.length / CHUNK));
  const prefix = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const chunks = [];
  for (let i = 0; i < n; i++) {
    const iv = new Uint8Array(12);
    iv.set(prefix, 0);
    new DataView(iv.buffer).setUint32(8, i, false);
    const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${drop_id}:${i}:${n}`), tagLength: 128 },
      key, audio.subarray(i * CHUNK, (i + 1) * CHUNK));
    chunks.push(Buffer.from(ct));
  }
  const metaJson = enc.encode(JSON.stringify({ title, mime, created_at, bytes: audio.length, n, nonce_prefix: b64u(prefix) }));
  const miv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const mct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: miv, additionalData: enc.encode(`${drop_id}:meta`) }, key, metaJson));
  const sealed = new Uint8Array(12 + mct.length);
  sealed.set(miv, 0); sealed.set(mct, 12);
  return { drop_id, meta: b64u(sealed), chunks };
}
