// Popup: renders lib/popup-state viewFor(snapshot) in the hardware unit from the mockups. It talks to the
// service worker only. A test-only `?tab=<id>` names the tab to record (the popup opened as a tab in e2e).
import { viewFor, type Snapshot, type View } from '../../lib/popup-state';
import { reportTarget } from '../../lib/report-link';
import { updateBannerHtml } from '../../lib/update-notice';

const $ = (id: string) => document.getElementById(id)!;
const qTab = Number(new URLSearchParams(location.search).get('tab')) || undefined;
const WAVE_BARS = 36;
const METER_SEGS = 14;
const levels: number[] = new Array(WAVE_BARS).fill(0);
let lastKey = '';
let lastUpdate = '';
let busy = false;
// For e2e: every distinct state the screen showed, in order.
const w = window as unknown as { __states: string[]; __view?: View };
w.__states = [];

function send<T = any>(msg: Record<string, unknown>): Promise<T> {
  return chrome.runtime.sendMessage({ target: 'background', ...msg });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function errIcon() {
  return '<svg class="err-ico" viewBox="0 0 30 30" aria-hidden="true"><path d="M15 24V8M9 14l6-6 6 6" fill="none" stroke="#F0717A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 27h18" stroke="#F0717A" stroke-width="2" stroke-dasharray="2 3"/></svg>';
}
function offIcon() {
  return '<svg class="err-ico" viewBox="0 0 30 30" aria-hidden="true"><rect x="3" y="7" width="24" height="16" rx="3" fill="none" stroke="#F0717A" stroke-width="2"/><path d="M10 15h10" stroke="#F0717A" stroke-width="2" stroke-linecap="round"/></svg>';
}

const queuedHtml = (v: View) => (v.queued ? `<div class="queued" id="queued"><span class="led blink"></span>${esc(v.queued)}</div>` : '');

function screenHtml(v: View): string {
  const say = `<div class="say" id="say">${esc(v.say)}</div>`;
  const sub = v.sub ? `<div class="sub${v.look === 'error' ? ' fix' : ''}" id="sub">${esc(v.sub)}</div>` : '';
  switch (v.look) {
    case 'rec':
    case 'amber':
      if (v.state === 'recording' || v.state === 'silent') {
        return `<div class="timer" id="timer"></div>
          <div class="recsay" id="say">${esc(v.say)}</div>
          <div class="wave" id="wave">${'<span></span>'.repeat(WAVE_BARS)}</div>
          <div class="meter" id="meter">${'<b></b>'.repeat(METER_SEGS)}</div>
          <div class="warn" id="warn">${esc(v.warn ?? '')}</div>`;
      }
      if (v.state === 'waiting') {
        // "1 clip waiting · Drop in": the copy is exact, "Drop in" is the button.
        const [head] = v.say.split(' · Drop in');
        return `<div class="say" id="say">${esc(head)} · <button class="btn go inline" data-act="dropin">Drop in</button></div>${sub}${queuedHtml(v)}`;
      }
      return `<svg class="amber-ico" viewBox="0 0 26 26" aria-hidden="true"><circle cx="13" cy="13" r="10" fill="none" stroke="#FFB21E" stroke-width="2"/><circle cx="13" cy="13" r="4" fill="#FFB21E"/></svg>${say}${sub}${queuedHtml(v)}`;
    case 'send':
      return `<div class="packet"><b></b><b></b><b></b></div>${say}${sub}<div class="track"><i></i></div>`;
    case 'landed':
      return `<div class="say" id="say"><span class="check">✓</span>${esc(v.say)}</div>${sub}${v.warn ? `<div class="warn" id="warn">${esc(v.warn)}</div>` : ''}
        <div class="mini"><div class="row"><span class="clip" style="left:4%;width:40%;background:#6FA8DC"></span></div>
        <div class="row"><span class="clip" style="left:10%;width:70%;background:#C27BA0"></span></div>
        <div class="row new"><span class="clip"></span></div><span class="ph"></span></div>`;
    case 'error':
      return `${v.state === 'offline' ? offIcon() : errIcon()}${say}${sub}${queuedHtml(v)}`;
    default:
      return `${say}${sub}${v.queued ? queuedHtml(v) : `<div class="wave still" style="height:30px">${'<span style="height:30%"></span>'.repeat(WAVE_BARS)}</div>`}`;
  }
}

function renderUpdate(s: Snapshot) {
  const key = s.update ? `${s.update.latest} ${s.update.url}` : '';
  if (key === lastUpdate) return;
  lastUpdate = key;
  const el = $('update');
  el.innerHTML = updateBannerHtml(s.update);
  el.hidden = !s.update;
}

function render(v: View, now: number, s: Snapshot) {
  w.__view = v;
  renderUpdate(s);
  if (w.__states[w.__states.length - 1] !== v.state) w.__states.push(v.state);
  const key = JSON.stringify([v.state, v.say, v.sub, v.buttons, v.queued, v.warn, v.led, v.ledText, v.rec, v.hint]);
  if (key !== lastKey) {
    lastKey = key;
    $('unit').dataset.state = v.state;
    $('led').className = `led ${v.led === 'on' ? '' : v.led}`.trim();
    $('ledtext').textContent = v.ledText;
    const scr = $('screen');
    scr.className = `screen${v.look === 'error' ? ' e' : ''}${v.state === 'connecting' ? ' pulse' : ''}`;
    scr.innerHTML = screenHtml(v);
    const rec = $('rec') as HTMLButtonElement;
    rec.className = `rec${v.rec === 'stop' ? ' stop' : ''}`;
    rec.disabled = v.rec === 'busy';
    rec.setAttribute('aria-label', v.rec === 'stop' ? 'Stop' : v.rec === 'busy' ? 'Record (busy)' : 'Record');
    $('hint').innerHTML = hintHtml(v.hint);
    $('buttons').innerHTML = v.buttons
      .filter((b) => b.id !== 'dropin' || v.state !== 'waiting')
      .map((b) => `<button class="btn${b.primary ? ' go' : ''}" data-act="${b.id}">${esc(b.label)}</button>`)
      .join(' ');
  }
  if (v.timer !== undefined && s.recording) {
    const secs = (now - s.recording.startedAt) / 1000;
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(Math.floor(secs % 60)).padStart(2, '0');
    const t = document.getElementById('timer');
    if (t) t.innerHTML = `${mm}:${ss}<small>.${Math.floor((secs * 10) % 10)}</small>`;
    const say = document.getElementById('say');
    if (say) say.textContent = v.say;
    drawLevel(v.level ?? 0);
  }
}

function hintHtml(h: string): string {
  // "Stop and send · ⌃⇧S" → "Stop and send" + <kbd>⌃⇧S</kbd>
  const [what, key] = h.split(' · ');
  return key ? `<b>${esc(what)}</b><br><kbd>${esc(key)}</kbd>` : esc(what).replace(/\n/g, '<br>');
}

function drawLevel(peak: number) {
  levels.shift();
  levels.push(peak);
  const wave = document.getElementById('wave');
  if (wave) [...wave.children].forEach((el, i) => ((el as HTMLElement).style.height = `${Math.max(4, Math.min(100, Math.sqrt(levels[i]) * 100))}%`));
  const meter = document.getElementById('meter');
  if (meter) {
    const db = peak > 0 ? 20 * Math.log10(peak) : -120;
    [...meter.children].forEach((el, i) => {
      const thr = -60 + ((i + 1) * 60) / METER_SEGS;
      el.className = db >= thr - 60 / METER_SEGS ? (i === METER_SEGS - 1 ? 'hot' : 'on') : '';
    });
  }
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const s = (await send<Snapshot>({ type: 'snapshot' })) as Snapshot;
    if (s && 'conn' in s) render(viewFor(s, Date.now()), Date.now(), s);
    setTimeout(tick, s?.recording ? 100 : 300);
  } catch {
    setTimeout(tick, 500);
  } finally {
    busy = false;
  }
}

async function act(id: string) {
  if (id === 'rec') {
    const v = w.__view;
    if (v?.rec === 'stop') await send({ type: 'stop' });
    else await send({ type: 'record', tabId: qTab });
  } else await send({ type: id });
  lastKey = '';
}

document.addEventListener('click', (e) => {
  const t = (e.target as HTMLElement).closest('[data-act], #rec') as HTMLElement | null;
  if (!t || (t as HTMLButtonElement).disabled) return;
  void act(t.id === 'rec' ? 'rec' : t.dataset.act!);
});

// "Report a problem": the device's report page if it answers, else how to report from the device or phone.
$('report').addEventListener('click', async () => {
  const base = ((await send<{ deviceBase?: string }>({ type: 'settings' })) ?? {}).deviceBase ?? 'http://127.0.0.1:47823';
  const t = await reportTarget(base, fetch, chrome.runtime.getURL('/report-help.html'));
  await chrome.tabs.create({ url: t.url });
  window.close();
});

// "Download" on the update banner: the release page in a new tab.
$('update').addEventListener('click', async (e) => {
  const a = (e.target as HTMLElement).closest('#update-link') as HTMLAnchorElement | null;
  if (!a) return;
  e.preventDefault();
  await chrome.tabs.create({ url: a.href });
  window.close();
});

void tick();
