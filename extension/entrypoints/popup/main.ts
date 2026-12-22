// Popup (F3 core, extended by F9): Arm, Save last 30 s, Download WAV, last capture, outbox with dead letters
// (Download WAV / Retry / Dismiss), service state (review counts, calibrating, stub warning), review list, settings.
// It reads state from the service worker only; the worker is the one that talks to the service.
import { checkDurability, durabilityWarning } from '../../lib/storage';
import { alertsHtml, esc, historyHtml, inputHtml, shortcutHtml, statusHtml, lastCaptureHtml, outboxHtml, reviewsHtml, serviceHtml } from './view';

const $ = (id: string) => document.getElementById(id)!;

function send<T = any>(msg: Record<string, unknown>): Promise<T> {
  return chrome.runtime.sendMessage({ target: 'background', ...msg });
}

/** Set innerHTML only when it changed, so buttons under the cursor are not replaced every second. */
function put(id: string, html: string) {
  const el = $(id);
  if (el.dataset.html !== html) {
    el.innerHTML = html;
    el.dataset.html = html;
  }
}

let settingsLoaded = false;
// The shortcut actually bound to 'mark' ('' = none bound, undefined = not read yet). Never a default guess.
let hotkey: string | undefined;
async function readHotkey() {
  const cs = await chrome.commands.getAll().catch(() => [] as chrome.commands.Command[]);
  hotkey = cs.find((c) => c.name === 'mark')?.shortcut ?? '';
  put('hotkey', `${shortcutHtml(hotkey)}${hotkey ? ' marks in, then out.' : ''}`);
}
let base = '';
let askPersist = true; // F3 follow-up: request persist() once per popup open, estimate() per refresh

async function refresh() {
  await readHotkey(); // re-read: the user may have just set it in chrome://extensions/shortcuts
  const r = await send({ type: 'status' });
  if (!r?.ok) return;
  const st = r.status;
  base = r.settings?.serviceBase ?? base;
  put('alert', alertsHtml(r.alerts));
  const warn = durabilityWarning(await checkDurability(navigator.storage, askPersist));
  askPersist = false;
  put('persist', warn ? `<div class="bad">${esc(warn)}</div>` : '');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  put('status', statusHtml(st, tab?.id, hotkey, Date.now()));
  put('armed', st.armed && st.tabMuted ? 'Tab muted: still recorded.' : '');
  // F3b: live input health from the offscreen meter (status.input), with the background's audible check.
  const ih = st.input ? { ...st.input, audible: r.inputHealth?.tabId === st.tabId ? r.inputHealth.audible : undefined } : undefined;
  put('input', inputHtml(ih, !!st.armed));
  ($('arm') as HTMLButtonElement).textContent = st.armed && st.tabId === tab?.id ? 'Re-arm this tab' : 'Arm this tab';
  ($('last30') as HTMLButtonElement).disabled = !st.armed;
  put('last', lastCaptureHtml(r.lastCapture));
  put('history', historyHtml(r.alertHistory));
  ($('download') as HTMLButtonElement).disabled = !r.lastCapture;
  put('outbox', outboxHtml(r.outbox));
  put('service', serviceHtml(r.service));
  if (!settingsLoaded && r.settings) {
    ($('set-base') as HTMLInputElement).value = r.settings.serviceBase;
    ($('set-offset') as HTMLInputElement).value = String(r.settings.mark_offset_ms);
    settingsLoaded = true;
  }
}

async function refreshReviews() {
  put('reviews', reviewsHtml(await send({ type: 'reviews' }), base));
}

function show(r: any) {
  $('msg').innerHTML = r?.ok === false ? `<span class="bad">${esc(r.error ?? 'failed')}</span>` : '';
}

$('arm').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) return show({ ok: false, error: 'no active tab' });
  show(await send({ type: 'arm', tabId: tab.id }));
  await refresh();
});
$('last30').addEventListener('click', async () => {
  show(await send({ type: 'last30' }));
  await refresh();
});
$('download').addEventListener('click', async () => show(await send({ type: 'download' })));
$('save').addEventListener('click', async () => {
  const r = await send({
    type: 'settings',
    set: { serviceBase: ($('set-base') as HTMLInputElement).value, mark_offset_ms: Number(($('set-offset') as HTMLInputElement).value) },
  });
  show(r);
  if (r?.ok) $('msg').innerHTML = '<span class="ok">Saved.</span>';
});

// Delegated buttons inside rendered lists (dead letters, alert, retry now).
// chrome:// URLs cannot be opened by a link from the popup; open the shortcuts page in a tab.
document.body.addEventListener('click', (ev) => {
  const a = (ev.target as HTMLElement).closest('a[data-act="shortcuts"]');
  if (!a) return;
  ev.preventDefault();
  void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

document.body.addEventListener('click', async (ev) => {
  const b = (ev.target as HTMLElement).closest('button[data-act]') as HTMLButtonElement | null;
  if (!b) return;
  const act = b.dataset.act!;
  const id = b.dataset.id;
  b.disabled = true;
  try {
    if (act === 'download') show(await send({ type: 'download', capture_id: id, whole: false }));
    else if (act === 'retry') show(await send({ type: 'retry', capture_id: id }));
    else if (act === 'acknowledge') show(await send({ type: 'acknowledge', capture_id: id }));
    else if (act === 'dismissAlert') show(await send({ type: 'dismissAlert', code: b.dataset.code }));
    else if (act === 'retryNow') show(await send({ type: 'retryNow' }));
  } finally {
    b.disabled = false;
    await refresh();
  }
});

void refresh().then(refreshReviews);
const timer = setInterval(refresh, 1000);
const reviewTimer = setInterval(refreshReviews, 30_000);
addEventListener('unload', () => {
  clearInterval(timer);
  clearInterval(reviewTimer);
});
