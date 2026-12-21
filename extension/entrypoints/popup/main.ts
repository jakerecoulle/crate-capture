// Minimal popup (F3): Arm, Save last 30 s, Download WAV, last-capture status. F9 extends it.
import type { LastCapture } from '../background';
import { checkDurability, durabilityWarning } from '../../lib/storage';

const $ = (id: string) => document.getElementById(id)!;

function send<T = any>(msg: Record<string, unknown>): Promise<T> {
  return chrome.runtime.sendMessage({ target: 'background', ...msg });
}

function dbfs(peak: number) {
  return peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)} dBFS` : 'silence';
}

function describe(last: LastCapture) {
  const when = new Date(last.at).toLocaleTimeString();
  const state =
    last.state === 'done' ? '<span class="ok">sent</span>' : last.state === 'dead' ? '<b>not sent</b>' : 'waiting to send';
  let html = `Last capture ${when}: ${last.seconds.toFixed(1)} s, peak ${dbfs(last.peak)}, ${state}.`;
  if (last.alert) html += `<div class="bad">${last.alert.code}: ${escape(last.alert.message)}</div>`;
  if (last.error) html += `<div class="row">${last.error.code}: ${escape(last.error.message)}</div>`;
  return html;
}

function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

async function refresh() {
  const r = await send({ type: 'status' });
  if (!r?.ok) return;
  const st = r.status;
  $('alert').innerHTML = r.lastAlert ? `<div class="bad">${r.lastAlert.code}: ${escape(r.lastAlert.message)}</div>` : '';
  // M2: checked live here (the popup is a window, so persist() can be requested too).
  const warn = durabilityWarning(await checkDurability(navigator.storage, true));
  $('persist').innerHTML = warn ? `<div class="bad">${escape(warn)}</div>` : '';
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  $('armed').innerHTML = st.armed
    ? `Armed${st.tabId === tab?.id ? ' (this tab)' : ' (another tab)'}${st.inMark ? ', <b>in mark set</b>' : ''}${st.tabMuted ? ' (tab muted: still recorded)' : ''}`
    : 'Not armed.';
  ($('arm') as HTMLButtonElement).textContent = st.armed && st.tabId === tab?.id ? 'Re-arm this tab' : 'Arm this tab';
  ($('last30') as HTMLButtonElement).disabled = !st.armed;
  if (r.lastCapture) $('last').innerHTML = describe(r.lastCapture);
  ($('download') as HTMLButtonElement).disabled = !r.lastCapture;
  $('outbox').textContent = r.outbox.pending || r.outbox.dead ? `Outbox: ${r.outbox.pending} waiting, ${r.outbox.dead} failed.` : '';
}

function show(r: any) {
  $('msg').innerHTML = r?.ok === false ? `<span class="bad">${escape(String(r.error ?? 'failed'))}</span>` : '';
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

void refresh();
setInterval(refresh, 1000);
