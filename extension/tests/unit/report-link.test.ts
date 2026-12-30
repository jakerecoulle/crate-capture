// lib/report-link: the popup's "Report a problem" goes to the device page when the device answers, else help.
import { describe, expect, it } from 'vitest';
import { HELP_PAGE, reportTarget } from '../../lib/report-link';

const BASE = 'http://127.0.0.1:47893';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('reportTarget', () => {
  it('device answers api 2 -> its /report page', async () => {
    const seen: string[] = [];
    const f = (async (url: string) => { seen.push(url); return json(200, { api: 2 }); }) as unknown as typeof fetch;
    expect(await reportTarget(BASE, f)).toEqual({ kind: 'device', url: `${BASE}/report` });
    expect(seen).toEqual([`${BASE}/v2/status`]);
  });
  it('refused, 403, 404 or an old api -> the help page', async () => {
    const answers: (() => Promise<Response>)[] = [
      () => Promise.reject(new TypeError('Failed to fetch')), async () => json(403, {}), async () => json(404, {}), async () => json(200, { api: 1 }),
    ];
    for (const a of answers) {
      expect(await reportTarget(BASE, a as unknown as typeof fetch)).toEqual({ kind: 'help', url: HELP_PAGE });
    }
  });
});
