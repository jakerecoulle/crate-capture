// S3 spike service worker: arm capture (action click or hotkey), mark in/out, save WAVs.

type ArmVia = 'action' | 'hotkey' | 'test';

interface Status {
  armedTabId?: number;
  lastMark?: unknown;
  log: { t: number; msg: string; data?: unknown }[];
}

export default defineBackground(() => {
  const status: Status = { log: [] };

  async function log(msg: string, data?: unknown) {
    const entry = { t: Date.now(), msg, data };
    status.log.push(entry);
    console.log('[s3]', msg, data ?? '');
    // Persist so a manual run (no devtools) can be inspected later.
    await chrome.storage.local.set({ s3log: status.log.slice(-200) });
  }

  async function ensureOffscreen() {
    const existing = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
    if (existing.length) return;
    await chrome.offscreen.createDocument({
      url: '/offscreen.html',
      reasons: [chrome.offscreen.Reason.USER_MEDIA],
      justification: 'Record tab audio into a lossless ring buffer',
    });
  }

  async function toOffscreen<T = any>(msg: Record<string, unknown>): Promise<T> {
    // The offscreen listener may not be registered the instant createDocument resolves.
    for (let i = 0; i < 20; i++) {
      try {
        const r = await chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
        if (r !== undefined) return r as T;
      } catch (e) {
        if (i === 19) throw e;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('offscreen did not answer');
  }

  async function arm(tabId: number, via: ArmVia) {
    const t0 = Date.now();
    try {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      await ensureOffscreen();
      const info = await toOffscreen({ type: 'start', streamId });
      if (!info.ok) throw new Error(info.error);
      status.armedTabId = tabId;
      await chrome.action.setBadgeText({ text: 'ON' });
      await log(`armed via ${via}`, { tabId, ms: Date.now() - t0, ...info });
      return { ok: true, ...info };
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      await log(`arm via ${via} FAILED`, { tabId, error });
      return { ok: false, error };
    }
  }

  async function mark() {
    const swTime = Date.now();
    const r = await toOffscreen({ type: 'mark', swTime });
    status.lastMark = r;
    if (r.phase === 'in') {
      await chrome.action.setBadgeText({ text: 'IN' });
      await log('mark in', r);
      return r;
    }
    if (r.phase === 'out') {
      await chrome.action.setBadgeText({ text: 'ON' });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const downloads: Record<string, number | string> = {};
      for (const [bits, url] of Object.entries(r.urls as Record<string, string>)) {
        try {
          downloads[bits] = await chrome.downloads.download({
            url,
            filename: `crate-capture/s3-${stamp}-${bits}bit.wav`,
            conflictAction: 'uniquify',
          });
        } catch (e) {
          downloads[bits] = `error: ${(e as Error).message}`;
        }
      }
      const out = { ...r, downloads };
      await log('mark out', out);
      return out;
    }
    await log('mark ignored', r);
    return r;
  }

  /** Local-network probe: POST from the service worker to a 127.0.0.1 server. */
  async function postProbe(url: string) {
    try {
      const res = await fetch(url, { method: 'POST', body: 'ping-from-sw', headers: { 'content-type': 'text/plain' } });
      return { ok: res.ok, status: res.status, body: await res.text() };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  chrome.action.onClicked.addListener((tab) => {
    if (tab.id !== undefined) void arm(tab.id, 'action');
  });

  chrome.commands.onCommand.addListener(async (command, tab) => {
    await log('command', { command, tabId: tab?.id, armed: status.armedTabId !== undefined });
    if (command !== 'mark') return;
    if (status.armedTabId === undefined) {
      // Spike question: can the hotkey alone (no prior action click) start capture?
      if (tab?.id === undefined) return void log('hotkey arm: no tab');
      const r = await arm(tab.id, 'hotkey');
      if (!r.ok) return;
    }
    await mark();
  });

  // Test hooks (driven by Playwright through the service worker).
  Object.assign(globalThis, {
    __s3: {
      arm: (tabId: number) => arm(tabId, 'test'),
      mark,
      postProbe,
      toOffscreen,
      status: () => status,
    },
  });
});
