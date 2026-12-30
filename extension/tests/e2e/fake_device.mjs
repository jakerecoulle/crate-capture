// Scripted stand-in for the Crate Capture device (contracts/drop-v2.md), for the extension e2e suite.
// Binds 127.0.0.1 on the first free port in 47893–47911. Checks Host and Origin like the real device
// (Host must be 127.0.0.1:<port>; Origin, when sent, any chrome-extension://),
// stores every drop it receives, and answers per a script:
//   { kind:'ok', recvMs?, placeMs?, arranger_visible? }   200 placed (GET 202 placing while it "places")
//   { kind:'error', status, code, message, fix? }        4xx/5xx error body (codes: contracts/drop-v2.md)
//   { kind:'hang', placeMs }                             POST never answers; GET 202 then 200 after placeMs
//   { kind:'waiting_rec', ms }                           GET 202 waiting_for_recording for ms, then placed
//   { kind:'duplicate' }                                 200 state:"duplicate"
// down() closes the listener (connection refused = Live closed); up() reopens the same port.
// Run alone: `node tests/e2e/fake_device.mjs` (prints the base URL; every drop answers ok).
import { createServer } from 'node:http';

export const PORTS = [47893, 47911];
export const EXT_ID = 'kgbhjcpfldnmldjocipmbjbfhdpebhef';

export async function createFakeDevice(opts = {}) {
  const state = {
    status: { api: 2, device_version: 'fake-0.1', live: { tempo: 120, sig: [4, 4], playing: false, playhead_bar: 33, song_beats: 128 }, busy: false, phone: { enabled: false }, update: null },
    script: [],
    fallback: { kind: 'ok', recvMs: 0, placeMs: 0 },
    received: [], // { id, name, headers, body: Buffer, at }
    results: new Map(), // id → { status, body }  (final)
    inflight: new Map(), // id → { state }
    rejected: [], // requests refused by the Host/Origin check
    track: 6,
    forbid: false, // test: every request gets 403 (allow-list excludes this browser)
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  let port;

  async function place(id, step, name) {
    state.inflight.set(id, { state: 'placing' });
    if (step.kind === 'waiting_rec') {
      state.inflight.set(id, { state: 'waiting_for_recording' });
      await sleep(step.ms ?? 1000);
      state.inflight.set(id, { state: 'placing' });
    }
    await sleep(step.placeMs ?? 0);
    let r;
    if (step.kind === 'error') r = { status: step.status ?? 500, body: { id, code: step.code, message: step.message ?? step.code, fix: step.fix ?? '' } };
    else {
      const track = ++state.track;
      const body = { id, state: step.kind === 'duplicate' ? 'duplicate' : 'placed', track_number: track, track_name: name, bar: 33, beat_time: 128, file_path: `/tmp/drops/${id}/${name}.wav`, trimmed_ms: { head: 0, tail: 0 }, dur_s: 1 };
      if (step.arranger_visible !== undefined) body.arranger_visible = step.arranger_visible;
      if (step.readback_mismatch) body.readback_mismatch = step.readback_mismatch;
      r = { status: 200, body };
    }
    state.inflight.delete(id);
    // Leader ruling 2026-12-29: placed, duplicate and WARP_STUCK (the clip is in Live) are stored and
    // replayed to a retried POST; every other error is not, so Retry with the same id really tries again.
    if (r.status === 200 || r.body.code === 'WARP_STUCK') state.results.set(id, r);
    return r;
  }

  const server = createServer((req, res) => {
    const origin = req.headers.origin;
    if (state.forbid) return send(res, 403, { code: 'FORBIDDEN', message: 'Wrong Host or Origin.', fix: 'Only the Crate Capture extension can send.' });
    if (req.headers.host !== `127.0.0.1:${port}` || (origin !== undefined && !origin.startsWith('chrome-extension://'))) {
      state.rejected.push({ host: req.headers.host, origin, url: req.url });
      return send(res, 403, { code: 'FORBIDDEN', message: 'bad Host or Origin', fix: '' });
    }
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/v2/status') return send(res, 200, state.status);
    const m = url.pathname.match(/^\/v2\/drops\/([^/]+)$/);
    if (req.method === 'GET' && m) {
      const id = decodeURIComponent(m[1]);
      const done = state.results.get(id);
      if (done) return send(res, done.status, done.body);
      const fl = state.inflight.get(id);
      if (fl) return send(res, 202, { id, state: fl.state });
      return send(res, 404, { id, code: 'NOT_FOUND', message: 'unknown drop', fix: '' });
    }
    if (req.method === 'POST' && url.pathname === '/v2/drops') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const id = String(req.headers['x-drop-id'] ?? '');
        const name = decodeURIComponent(String(req.headers['x-drop-name'] ?? ''));
        state.received.push({ id, name, headers: { ...req.headers }, body: Buffer.concat(chunks), at: Date.now() });
        const prior = state.results.get(id);
        if (prior) return send(res, prior.status, prior.body); // idempotent
        if (state.inflight.has(id)) return; // a retry while placing: the first POST answers
        const step = state.script.shift() ?? state.fallback;
        state.inflight.set(id, { state: 'receiving' });
        await sleep(step.recvMs ?? 0);
        if (step.kind === 'hang') {
          void place(id, { kind: 'ok', placeMs: step.placeMs ?? 0 }, name);
          return; // never answer this POST
        }
        const r = await place(id, step, name);
        if (!res.destroyed) send(res, r.status, r.body);
      });
      return;
    }
    send(res, 404, { code: 'NOT_FOUND', message: req.url, fix: '' });
  });
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  const listen = (p) =>
    new Promise((resolve, reject) => {
      const onErr = (e) => {
        server.off('listening', onOk);
        reject(e);
      };
      const onOk = () => {
        server.off('error', onErr);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(p, '127.0.0.1');
    });

  for (let p = opts.port ?? PORTS[0]; p <= PORTS[1]; p++) {
    try {
      await listen(p);
      port = p;
      break;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  if (!port) throw new Error(`no free port in ${PORTS.join('–')}`);

  const close = () =>
    new Promise((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    });

  return {
    get port() {
      return port;
    },
    get base() {
      return `http://127.0.0.1:${port}`;
    },
    state,
    /** queue answers for the next drops */
    next(...steps) {
      state.script.push(...steps);
    },
    setLive(live) {
      Object.assign(state.status.live, live);
    },
    setApi(api) {
      state.status.api = api;
    },
    /** #193: what /v2/status says in `update` ({latest, url} or null) */
    setUpdate(update) {
      state.status.update = update;
    },
    down: close,
    up: () => listen(port),
    close,
    reset() {
      state.script.length = 0;
      state.received.length = 0;
      state.rejected.length = 0;
      state.results.clear();
      state.inflight.clear();
      state.status.api = 2;
      state.status.update = null;
      state.forbid = false;
      Object.assign(state.status.live, { playing: false, song_beats: 128, playhead_bar: 33 });
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const d = await createFakeDevice();
  console.log(`fake device on ${d.base}`);
}
