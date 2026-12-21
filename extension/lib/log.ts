// Small structured log kept in chrome.storage.local (last 200 lines) so a run without devtools
// can still be inspected. Every line about a capture carries its capture_id.

export interface LogLine {
  t: string;
  level: 'info' | 'warn' | 'error';
  msg: string;
  capture_id?: string;
  data?: unknown;
}

export const LOG_KEY = 'log';
const MAX = 200;

let chain: Promise<unknown> = Promise.resolve();

export function log(level: LogLine['level'], msg: string, data?: Record<string, unknown> & { capture_id?: string }) {
  const { capture_id, ...rest } = data ?? {};
  const line: LogLine = { t: new Date().toISOString(), level, msg };
  if (capture_id) line.capture_id = capture_id;
  if (Object.keys(rest).length) line.data = rest;
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)('[crate-capture]', msg, data ?? '');
  // Serialize read-modify-write so concurrent lines are not lost.
  chain = chain
    .then(async () => {
      if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
      const cur = ((await chrome.storage.local.get(LOG_KEY))[LOG_KEY] as LogLine[] | undefined) ?? [];
      cur.push(line);
      await chrome.storage.local.set({ [LOG_KEY]: cur.slice(-MAX) });
    })
    .catch(() => {});
  return chain;
}
