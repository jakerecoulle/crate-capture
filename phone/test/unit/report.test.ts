// Phone "Report a problem" (#183): built from phone-side state only, scrubbed; the API call; plain errors.
import { describe, expect, it } from 'vitest';
import { RelayApi, ApiError } from '../../src/api';
import type { DropRecord, MacRecord } from '../../src/db';
import { APP_VERSION, buildPhoneReport, phoneEvents, phoneLog, reportErrorText, withNote } from '../../src/report';
import { hashTitle } from '../../src/scrub.mjs';

const tok = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[b % 64]).join('');
const mac = (over: Partial<MacRecord> = {}): MacRecord => ({
  mac_id: 'm1', mac_name: 'Zedtest Studio Mac', phone_id: 'p1', phone_token: tok(), k: tok(), phone_name: 'Zed Phone', paired_at: '2026-12-29T00:00:00.000Z', ...over,
});
const drop = (over: Partial<DropRecord> = {}): DropRecord => ({
  drop_id: '0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6a7b', mac_id: 'm1', title: 'Secret Memo 1', mime: 'audio/wav', bytes: 1000, n: 1,
  created_at: '2026-12-29T10:00:00.000Z', nonce_prefix: tok(), x_meta: tok(), state: 'failed', progress: 1, updated_at: Date.parse('2026-12-29T10:00:02.000Z'),
  result: { status: 'failed', code: 'LIVE_BUSY', message: "Live didn't answer." } as DropRecord['result'], ...over,
});

describe('buildPhoneReport', () => {
  it('versions, errors with timings, status counts; no titles, Mac or phone names, tokens or keys', () => {
    const m = mac();
    const d = drop();
    phoneLog(`pair failed RATE_LIMITED for ${m.mac_name}`);
    const r = buildPhoneReport({ macs: [m, mac({ mac_id: 'm2', unpaired: true })], drops: [d, drop({ state: 'placed', result: undefined })], online: { m1: true }, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X)', standalone: true });
    expect(r.source).toBe('phone');
    expect((r.versions as Record<string, string>).app).toBe(APP_VERSION);
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    const errors = r.errors as Record<string, unknown>[];
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'LIVE_BUSY', ms: 2000, title: hashTitle('Secret Memo 1') });
    expect(r.status).toEqual({ macs: 2, unpaired: 1, online: 1 });
    const s = JSON.stringify(r);
    for (const bad of ['Secret Memo', 'Zedtest Studio', 'Zed Phone', m.phone_token, m.k, d.x_meta, d.nonce_prefix]) expect(s).not.toContain(bad);
    expect((r.log_tail as string[]).some((l) => l.includes('pair failed RATE_LIMITED'))).toBe(true);
  });

  it('the note is scrubbed with the same rules', () => {
    const state = { macs: [mac()], drops: [drop()] };
    const n = withNote({ source: 'phone' }, 'Secret Memo 1 failed on Zedtest Studio Mac, mail me at a@b.example', state).note as string;
    expect(n).not.toContain('Secret Memo');
    expect(n).not.toContain('Zedtest');
    expect(n).toContain('<email>');
  });

  it('the session log keeps the last 100 lines', () => {
    for (let i = 0; i < 150; i++) phoneLog(`e${i}`);
    const e = phoneEvents();
    expect(e).toHaveLength(100);
    expect(e.at(-1)).toMatch(/ e149$/);
  });
});

describe('RelayApi.report and copy', () => {
  it('POSTs JSON to /v1/reports without auth; maps REPORTS_OFF', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    let status = 201;
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return status === 201 ? Response.json({ report_id: 'r-abc' }, { status }) : Response.json({ code: 'REPORTS_OFF', message: 'off' }, { status });
    }) as typeof fetch;
    const api = new RelayApi('', f);
    expect(await api.report({ source: 'phone' })).toEqual({ report_id: 'r-abc' });
    expect(seen[0].url).toBe('/v1/reports');
    expect(seen[0].init.method).toBe('POST');
    expect(seen[0].init.headers).toEqual({ 'Content-Type': 'application/json' });
    status = 503;
    const e = await api.report({ source: 'phone' }).catch((x) => x as ApiError);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe('REPORTS_OFF');
    expect(reportErrorText('REPORTS_OFF')).toMatch(/^Reports are turned off/);
    expect(reportErrorText('NETWORK')).toMatch(/Couldn't reach/);
  });
});
