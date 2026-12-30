// Crate Capture phone PWA. Strict-CSP friendly: no inline script, no innerHTML with data.
import { ApiError, RelayApi } from './api';
import { db, type DropRecord, type MacRecord } from './db';
import { defaultPhoneName, displayCode, parsePairFragment, parseTypedPairing, type PairFragment } from './pair';
import { baseMime, extFor, fmtClock, mimeFromName, startRecording, type Recording } from './recorder';
import { FINAL_STATES, isSettled, statusLine } from './status';
import { prepareDrop, uploadDrop } from './upload';

const POLL_MS = 2000;
const KEEP_DROPS = 50;

const api = new RelayApi('');
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (el: HTMLElement, on: boolean) => { el.hidden = !on; };

const macOnline = new Map<string, boolean>();
const inFlight = new Set<string>();
let currentMacId: string | null = null;

// ---------------------------------------------------------------- boot

void boot();

async function boot() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => { /* offline install is optional */ });
  }
  const path = location.pathname.replace(/\/+$/, '').replace(/\.html$/, '');
  if (path === '/p') {
    // Read the fragment once, then drop it from the address bar and history. It is never sent.
    const frag = parsePairFragment(location.hash);
    if (location.hash) history.replaceState(null, '', '/p');
    return showPair(frag);
  }
  await showHome();
}

// ---------------------------------------------------------------- pairing

function pairError(msg: string | null) {
  const el = $('pair-err');
  el.textContent = msg ?? '';
  show(el, !!msg);
}

function wireCodeForm() {
  const form = $<HTMLFormElement>('code-form');
  show(form, true);
  form.onsubmit = (e) => {
    e.preventDefault();
    const f = parseTypedPairing($<HTMLInputElement>('code-input').value);
    if (!f.code) return pairError('That isn\'t a pairing code. It looks like K7Q-4MZ.');
    if (!f.k) return pairError(`Code ${displayCode(f.code)} needs its key: scan the QR to pair.`);
    showPair(f);
  };
}

function showPair(f: PairFragment) {
  show($('home'), false);
  if (!f.code || !f.k) {
    show($('empty'), true);
    show($('pair'), false);
    wireCodeForm();
    if (f.code && !f.k) pairError('This link has no key: scan the QR to pair.');
    return;
  }
  show($('empty'), false);
  show($('code-form'), false);
  show($('pair'), true);
  pairError(null);
  $('pair-title').textContent = `Pair with ${f.macName ?? 'your Mac'}`;
  const name = $<HTMLInputElement>('phone-name');
  name.value ||= defaultPhoneName(navigator.userAgent);
  const go = $<HTMLButtonElement>('pair-go');
  go.onclick = async () => {
    const phone_name = name.value.trim() || defaultPhoneName(navigator.userAgent);
    go.disabled = true;
    go.textContent = 'Pairing…';
    try {
      const r = await api.claim(f.code!, phone_name);
      const mac: MacRecord = {
        mac_id: r.mac_id,
        mac_name: r.mac_name || f.macName || 'My Mac',
        phone_id: r.phone_id,
        phone_token: r.phone_token,
        k: f.k!,
        phone_name,
        paired_at: (await db.getMac(r.mac_id))?.paired_at ?? new Date().toISOString(),
      };
      await db.putMac(mac); // re-pairing the same Mac replaces its row
      await db.setKv('current_mac', mac.mac_id);
      $('pair-done-title').textContent = `Paired with ${mac.mac_name}`;
      show($('pair-ask'), false);
      show($('pair-done'), true);
    } catch (e) {
      const err = e as ApiError;
      pairError(
        err.code === 'PAIR_CODE' || err.status === 404 ? 'That code expired or was already used. Make a new one on your Mac.'
          : err.code === 'RATE_LIMITED' ? 'Too many tries. Wait a few minutes, then scan a new code.'
          : err.code === 'NETWORK' ? 'Couldn\'t reach the relay. Check your connection and try again.'
          : `Pairing failed (${err.code}).`,
      );
      go.disabled = false;
      go.textContent = 'Pair';
    }
  };
}

// ---------------------------------------------------------------- home

async function showHome() {
  const macs = await db.macs();
  show($('pair'), false);
  if (!macs.length) {
    show($('home'), false);
    show($('empty'), true);
    wireCodeForm();
    return;
  }
  show($('empty'), false);
  show($('code-form'), false);
  show($('home'), true);
  const saved = await db.getKv<string>('current_mac');
  currentMacId = macs.some((m) => m.mac_id === saved) ? saved! : macs[0].mac_id;
  wireHome();
  await render();
  await importShared();
  await resumeAll(); // re-check the Sent list and resume interrupted uploads
  startPolling();
}

function wireHome() {
  const sel = $<HTMLSelectElement>('send-to');
  sel.onchange = async () => {
    currentMacId = sel.value;
    await db.setKv('current_mac', currentMacId);
    await render();
  };
  const file = $<HTMLInputElement>('file');
  $('pick').onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files?.[0];
    file.value = '';
    if (f) await send(f, f.name, f.type || mimeFromName(f.name));
  };
  $('rec').onclick = toggleRecord;
  $('status-retry').onclick = async () => {
    const d = (await dropsForCurrent())[0];
    if (d) await retry(d);
  };
  $('forget-mac').onclick = async () => {
    if (!currentMacId) return;
    await db.deleteMac(currentMacId);
    for (const d of (await db.drops()).filter((x) => x.mac_id === currentMacId)) await db.deleteDrop(d.drop_id);
    location.replace('/');
  };
}

async function currentMac(): Promise<MacRecord | undefined> {
  return currentMacId ? db.getMac(currentMacId) : undefined;
}

async function dropsForCurrent(): Promise<DropRecord[]> {
  return (await db.drops()).filter((d) => d.mac_id === currentMacId);
}

// ---------------------------------------------------------------- recording

let recording: Recording | null = null;
let tick: number | undefined;

async function toggleRecord() {
  const btn = $<HTMLButtonElement>('rec');
  const timer = $('timer');
  if (!recording) {
    try {
      btn.disabled = true;
      recording = await startRecording();
    } catch {
      setStatus({ say: 'Microphone blocked', sub: 'Allow the microphone for this site, or pick a file.', tone: 'err', retry: false });
      return;
    } finally {
      btn.disabled = false;
    }
    btn.classList.add('on');
    btn.setAttribute('aria-label', 'Stop and send');
    show(timer, true);
    const started = recording.startedAt;
    timer.textContent = fmtClock(0);
    tick = window.setInterval(() => { timer.textContent = fmtClock(Date.now() - started); }, 250);
    setStatus({ say: 'Recording…', sub: 'Tap again to stop and send.', tone: 'busy', retry: false });
    return;
  }
  const rec = recording;
  recording = null;
  window.clearInterval(tick);
  btn.classList.remove('on');
  btn.setAttribute('aria-label', 'Record');
  show(timer, false);
  const blob = await rec.stop();
  const mime = baseMime(blob.type || rec.mime);
  await send(blob, `Phone memo ${stamp(new Date())}.${extFor(mime)}`, mime);
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------- send / upload / poll

async function send(blob: Blob, title: string, mime: string) {
  const mac = await currentMac();
  if (!mac) return;
  if (mac.unpaired) return render();
  const drop = await prepareDrop(mac, { title, mime: baseMime(mime), bytes: blob.size });
  await db.putBlob(drop.drop_id, blob);
  await db.putDrop(drop);
  await prune();
  await render();
  await upload(drop);
}

async function save(d: DropRecord) {
  await db.putDrop(d);
  if (d.error?.code === 'UNAUTHORIZED') await markUnpaired(d.mac_id);
  if (FINAL_STATES.has(d.state)) await db.deleteBlob(d.drop_id);
  await render();
}

async function markUnpaired(macId: string) {
  const m = await db.getMac(macId);
  if (m && !m.unpaired) await db.putMac({ ...m, unpaired: true });
}

async function upload(drop: DropRecord) {
  if (inFlight.has(drop.drop_id)) return;
  const mac = await db.getMac(drop.mac_id);
  const blob = await db.getBlob(drop.drop_id);
  if (!mac) return;
  if (!blob) {
    drop.error = { code: 'GONE', message: 'The audio is no longer on this phone' };
    return save(drop);
  }
  inFlight.add(drop.drop_id);
  try {
    await uploadDrop(drop, mac, blob, { api, save });
  } finally {
    inFlight.delete(drop.drop_id);
  }
  // The last save rendered while the drop was still in flight (no Retry button): render again.
  if (drop.error) await render();
  else await check(drop);
}

/** One status call for a drop on the relay. */
async function check(drop: DropRecord) {
  const mac = await db.getMac(drop.mac_id);
  if (!mac || mac.unpaired) return;
  try {
    const s = await api.status(mac.phone_token, drop.drop_id);
    macOnline.set(drop.mac_id, s.mac_online);
    const changed = s.state !== drop.state || s.mac_online !== drop.mac_online
      || JSON.stringify(s.result ?? null) !== JSON.stringify(drop.result ?? null);
    drop.state = s.state;
    drop.mac_online = s.mac_online;
    drop.result = s.result;
    if (changed) await save(drop);
    else render();
  } catch (e) {
    const err = e as ApiError;
    if (err.code === 'NETWORK' || err.code === 'SERVER') return; // try again next tick
    drop.error = { code: err.code, message: err.message };
    await save(drop);
  }
}

const needsUpload = (d: DropRecord) => !d.error && (d.state === 'local' || d.state === 'uploading');
const needsPoll = (d: DropRecord) => !d.error && !isSettled(d.state) && !needsUpload(d);

async function resumeAll() {
  const drops = await db.drops();
  await Promise.all(drops.filter(needsPoll).map(check));
  for (const d of drops.filter(needsUpload)) void upload(d);
}

let pollTimer: number | undefined;
function startPolling() {
  const run = async () => {
    if (document.visibilityState === 'visible') {
      const drops = (await db.drops()).filter((d) => needsPoll(d) && !inFlight.has(d.drop_id));
      await Promise.all(drops.map(check));
    }
    pollTimer = window.setTimeout(run, POLL_MS);
  };
  window.clearTimeout(pollTimer);
  pollTimer = window.setTimeout(run, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void resumeAll();
  });
}

async function retry(stale: DropRecord) {
  const d = (await db.getDrop(stale.drop_id)) ?? stale;
  const mac = await db.getMac(d.mac_id);
  if (!mac || mac.unpaired) return;
  if (d.error) {
    // Upload-side failure: resume the same drop (the header PUT tells us which chunks it has).
    delete d.error;
    if (d.state === 'failed') d.state = 'uploading';
    await db.putDrop(d);
    return upload(d);
  }
  if (d.state === 'failed') {
    try {
      await api.retry(mac.phone_token, d.drop_id);
      d.state = 'uploaded';
      delete d.result;
      await save(d);
      return check(d);
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'UNAUTHORIZED') { d.error = { code: err.code }; return save(d); }
      // The relay no longer has the chunks: send the audio again as a new drop.
      const blob = await db.getBlob(d.drop_id);
      if (!blob) { d.error = { code: 'GONE', message: 'The audio is no longer on this phone' }; return save(d); }
      await db.deleteDrop(d.drop_id);
      return send(blob, d.title, d.mime);
    }
  }
}

async function prune() {
  const old = (await db.drops()).slice(KEEP_DROPS).filter((d) => isSettled(d.state));
  for (const d of old) await db.deleteDrop(d.drop_id);
}

// ---------------------------------------------------------------- share target (Android)

async function importShared() {
  if (!('caches' in window)) return;
  const cache = await caches.open('share-inbox');
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    await cache.delete(req);
    if (!res) continue;
    const blob = await res.blob();
    const name = decodeURIComponent(res.headers.get('X-Name') || 'Shared audio');
    await send(blob, name, blob.type || mimeFromName(name));
  }
  if (location.search) history.replaceState(null, '', '/');
}

// ---------------------------------------------------------------- render

function setStatus(line: ReturnType<typeof statusLine>, progress?: number) {
  const box = $('status');
  box.className = `status ${line.tone}`;
  $('status-say').textContent = line.say;
  const sub = $('status-sub');
  sub.textContent = line.sub ?? '';
  show(sub, !!line.sub);
  const track = $('status-track');
  show(track, line.tone === 'busy' && progress != null && progress < 1);
  $('status-bar').style.width = `${Math.round((progress ?? 0) * 100)}%`;
  show($('status-retry'), line.retry);
}

let renderQueued = false;
function render(): Promise<void> {
  if (renderQueued) return Promise.resolve();
  renderQueued = true;
  return new Promise((resolve) => queueMicrotask(async () => {
    renderQueued = false;
    await renderNow();
    resolve();
  }));
}

async function renderNow() {
  const macs = await db.macs();
  const mac = macs.find((m) => m.mac_id === currentMacId);
  // Send to picker
  const sel = $<HTMLSelectElement>('send-to');
  sel.replaceChildren(...macs.map((m) => {
    const o = document.createElement('option');
    o.value = m.mac_id;
    o.textContent = m.unpaired ? `${m.mac_name} (unpaired)` : m.mac_name;
    return o;
  }));
  if (currentMacId) sel.value = currentMacId;
  const led = $('mac-led');
  const online = currentMacId ? macOnline.get(currentMacId) : undefined;
  led.className = `led${mac?.unpaired ? ' err' : online ? '' : ' off'}`;
  $<HTMLButtonElement>('rec').disabled = !mac || !!mac.unpaired;
  $<HTMLButtonElement>('pick').disabled = !mac || !!mac.unpaired;
  show($('forget-mac'), !!mac?.unpaired);

  const drops = (await db.drops()).filter((d) => d.mac_id === currentMacId);
  if (recording) { /* keep "Recording…" */ }
  else if (mac?.unpaired) setStatus(statusLine({ state: 'local', error: { code: 'UNAUTHORIZED' } }));
  else if (drops[0]) setStatus(statusLine(drops[0]), drops[0].progress);
  else setStatus({ say: 'Ready', sub: 'Record or pick a file. It lands on a new track in Live.', tone: 'ok', retry: false });

  // Sent list
  const list = $('sent');
  show($('sent-h'), drops.length > 0);
  list.replaceChildren(...drops.map((d) => {
    const line = statusLine(d);
    const li = document.createElement('li');
    li.className = line.tone;
    li.dataset.dropId = d.drop_id;
    const t = document.createElement('div');
    t.className = 't';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = d.title;
    const st = document.createElement('div');
    st.className = 'st';
    st.textContent = line.say;
    t.append(name, st);
    li.append(t);
    if (line.retry && !inFlight.has(d.drop_id)) {
      const b = document.createElement('button');
      b.className = 'btn sm';
      b.type = 'button';
      b.textContent = 'Retry';
      b.onclick = () => { b.disabled = true; void retry(d); };
      li.append(b);
    }
    return li;
  }));
}
