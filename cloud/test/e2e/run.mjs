// End-to-end: real `wrangler dev` on 127.0.0.1:47905 (inspector 47906), a Node "device" holding the
// real WebSocket and a Node "phone" doing what the PWA does. Uses the contract's crypto exactly
// (../e2e-crypto.mjs): encrypt -> upload -> push -> fetch chunks -> decrypt -> ack -> phone sees placed.
// Usage: node test/e2e/run.mjs            (starts and stops wrangler itself)
//        RELAY_URL=http://127.0.0.1:47905 node test/e2e/run.mjs   (against one already running)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { decryptDrop, encryptDrop, newKey, uuid7 } from '../e2e-crypto.mjs';

const PORT = 47905;
const INSPECTOR = 47906;
const cloud = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const BASE = process.env.RELAY_URL ?? `http://127.0.0.1:${PORT}`;
const step = (s) => console.log(`e2e: ${s}`);

async function startWrangler() {
  const state = mkdtempSync(join(tmpdir(), 'crate-relay-e2e-'));
  const bin = join(cloud, 'node_modules', '.bin', 'wrangler');
  const child = spawn(bin, ['dev', '--ip', '127.0.0.1', '--port', String(PORT), '--inspector-port', String(INSPECTOR),
    '--persist-to', state, '--show-interactive-dev-session=false', '--log-level', 'warn'], {
    cwd: cloud, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1' },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const end = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`wrangler exited ${child.exitCode}\n${out}`);
    try {
      if ((await fetch(`${BASE}/`)).ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > end) throw new Error(`wrangler did not start in 60 s\n${out}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  return { stop: () => { child.kill('SIGTERM'); rmSync(state, { recursive: true, force: true }); }, log: () => out };
}

async function api(method, path, { token, json, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (json) h['Content-Type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, { method, headers: h, body: json ? JSON.stringify(json) : body });
  return r;
}
async function ok(r, status = 200) {
  if (r.status !== status) throw new Error(`${r.url}: ${r.status} ${await r.text()}`);
  return r.headers.get('content-type')?.includes('json') ? r.json() : r.arrayBuffer();
}

/** The device: one socket, JSON frames, pings every 30 s like relay.mjs. */
function connect(mac) {
  const url = `${BASE.replace(/^http/, 'ws')}/v1/macs/${mac.mac_id}/socket`;
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${mac.mac_secret}` } });
  const queue = [];
  const waiters = [];
  ws.onmessage = (e) => {
    const m = e.data === 'pong' ? 'pong' : JSON.parse(e.data);
    queue.push(m);
    waiters.splice(0).forEach((w) => w());
  };
  ws.onclose = (e) => {
    queue.push({ t: 'close', code: e.code });
    waiters.splice(0).forEach((w) => w());
  };
  const next = async (t, ms = 10_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const k = queue.findIndex((m) => m === t || m?.t === t);
      if (k >= 0) return queue.splice(k, 1)[0];
      if (Date.now() > end) throw new Error(`no ${t} in ${ms} ms: ${JSON.stringify(queue)}`);
      await new Promise((r) => { waiters.push(r); setTimeout(r, 100); });
    }
  };
  const opened = new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  return { ws, next, opened, send: (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m)) };
}

async function main() {
  const wr = process.env.RELAY_URL ? null : await startWrangler();
  const t0 = Date.now();
  try {
    // PWA is served with the CSP
    const home = await fetch(`${BASE}/p`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);

    step('device registers the Mac and makes a pairing code');
    const mac = await ok(await api('POST', '/v1/macs', { json: { name: 'E2E Mac' } }), 201);
    const kE2e = newKey(); // stays on the device and travels to the phone only in the QR fragment
    const { code } = await ok(await api('POST', `/v1/macs/${mac.mac_id}/pairing`, { token: mac.mac_secret }), 201);

    step('device opens its WebSocket');
    const dev = connect(mac);
    await dev.opened;
    dev.send({ t: 'hello', device_version: 'e2e' });
    assert.deepEqual(await dev.next('welcome'), { t: 'welcome', mac_name: 'E2E Mac' });
    dev.send('ping');
    assert.equal(await dev.next('pong'), 'pong');

    step('a second device socket is refused');
    const dup = connect(mac);
    assert.equal((await dup.next('error')).code, 'ALREADY_CONNECTED');
    assert.equal((await dup.next('close')).code, 4009);

    step('phone claims the code (typed with the dash)');
    const phone = await ok(await api('POST', '/v1/pair/claim', { json: { code, phone_name: 'E2E Phone' } }), 201);
    assert.equal(phone.mac_id, mac.mac_id);
    assert.equal((await dev.next('phone_paired')).phone_name, 'E2E Phone');

    step('phone encrypts 2.5 MiB and uploads it in chunks (one chunk resent to prove resume)');
    const audio = randomBytes(Math.floor(2.5 * 1024 * 1024));
    const dropId = uuid7();
    const enc = encryptDrop(kE2e, dropId, audio, { title: 'Voice memo 12', mime: 'audio/mp4' });
    const hdr = { 'X-Meta': enc.meta, 'X-Chunks': String(enc.n), 'X-Bytes': String(enc.bytes) };
    assert.deepEqual(await ok(await api('PUT', `/v1/drops/${dropId}`, { token: phone.phone_token, headers: hdr })), { state: 'uploading', have: [] });
    await ok(await api('PUT', `/v1/drops/${dropId}/chunks/0`, { token: phone.phone_token, body: enc.chunks[0] }));
    const resume = await ok(await api('PUT', `/v1/drops/${dropId}`, { token: phone.phone_token, headers: hdr }));
    assert.deepEqual(resume.have, [0]);
    for (let i = 1; i < enc.n; i++) await ok(await api('PUT', `/v1/drops/${dropId}/chunks/${i}`, { token: phone.phone_token, body: enc.chunks[i] }));

    step('device gets the push, fetches the chunks, decrypts');
    const push = await dev.next('drop');
    assert.equal(push.drop_id, dropId);
    assert.equal(push.n, enc.n);
    assert.equal(push.bytes, enc.bytes);
    assert.equal(push.meta, enc.meta);
    assert.match(push.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); // ISO 8601 UTC with ms
    assert.deepEqual(await ok(await api('GET', `/v1/drops/${dropId}`, { token: phone.phone_token })), { drop_id: dropId, state: 'delivering', mac_online: true });
    const got = [];
    for (let i = 0; i < push.n; i++) got.push(Buffer.from(await ok(await api('GET', `/v1/drops/${dropId}/chunks/${i}`, { token: mac.mac_secret }))));
    const { meta, audio: back } = decryptDrop(kE2e, dropId, push.meta, got);
    assert.equal(meta.title, 'Voice memo 12');
    assert.match(meta.created_at, /Z$/);
    assert.equal(meta.bytes, audio.length);
    assert.ok(back.equals(audio), 'decrypted audio matches');

    step('device acks a retryable failure; phone retries; device gets it again');
    dev.send({ t: 'ack', drop_id: dropId, result: { status: 'failed', code: 'LIVE_BUSY', message: 'Live is busy', retryable: true } });
    for (let k = 0; k < 50 && (await ok(await api('GET', `/v1/drops/${dropId}`, { token: phone.phone_token }))).state !== 'failed'; k++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal((await ok(await api('POST', `/v1/drops/${dropId}/retry`, { token: phone.phone_token }))).state, 'delivering');
    assert.equal((await dev.next('drop')).drop_id, dropId);

    step('device acks placed; phone sees track and bar, chunks are gone');
    dev.send({ t: 'ack', drop_id: dropId, result: { status: 'placed', track_number: 7, track_name: 'Voice memo 12', bar: 33 } });
    let st;
    for (let k = 0; k < 50; k++) {
      st = await ok(await api('GET', `/v1/drops/${dropId}`, { token: phone.phone_token }));
      if (st.state === 'placed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(st, { drop_id: dropId, state: 'placed', result: { status: 'placed', track_number: 7, bar: 33 }, mac_online: true });
    assert.equal((await api('GET', `/v1/drops/${dropId}/chunks/0`, { token: mac.mac_secret })).status, 404);

    step('revoke: the phone gets 401; reset: the Mac does too');
    assert.equal((await api('DELETE', `/v1/macs/${mac.mac_id}/phones/${phone.phone_id}`, { token: mac.mac_secret })).status, 204);
    assert.equal((await api('GET', `/v1/drops/${dropId}`, { token: phone.phone_token })).status, 401);
    assert.equal((await api('DELETE', `/v1/macs/${mac.mac_id}`, { token: mac.mac_secret })).status, 204);
    assert.equal((await dev.next('close')).code, 4001);
    assert.equal((await api('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret })).status, 401);
    console.log(`e2e: PASS in ${Date.now() - t0} ms (${enc.n} chunks, ${enc.bytes} bytes)`);
  } catch (e) {
    if (wr) console.error(wr.log());
    throw e;
  } finally {
    wr?.stop();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
