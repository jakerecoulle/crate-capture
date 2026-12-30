import { SELF } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { BASE, call, newMac, pairPhone } from './helpers';

describe('http', () => {
  it('serves the PWA (placeholder or phone/dist) at / and /p with a strict CSP', async () => {
    for (const path of ['/', '/p']) {
      const r = await SELF.fetch(`${BASE}${path}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('Content-Type')).toContain('text/html');
      const csp = r.headers.get('Content-Security-Policy')!;
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain('unsafe-inline');
      expect(csp).not.toContain('unsafe-eval');
      expect(csp).toContain("frame-ancestors 'none'");
      expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(await r.text()).toContain('<html');
    }
  });

  it('API errors are JSON {code, message}; unknown routes 404', async () => {
    const r = await call('GET', '/v1/nope');
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ code: 'NOT_FOUND', message: expect.any(String) });
    expect(r.headers.get('Cache-Control')).toBe('no-store');
  });

  it('CORS: only the own origin (and configured PWA origins) get Access-Control-Allow-Origin', async () => {
    const own = await call('GET', '/v1/nope', { headers: { Origin: BASE } });
    expect(own.headers.get('Access-Control-Allow-Origin')).toBe(BASE);
    const evil = await call('GET', '/v1/nope', { headers: { Origin: 'https://evil.example' } });
    expect(evil.headers.get('Access-Control-Allow-Origin')).toBeNull();
    const deployed = await call('GET', '/v1/nope', { headers: { Origin: 'https://crate-drop.ncllc.workers.dev' } });
    expect(deployed.headers.get('Access-Control-Allow-Origin')).toBe('https://crate-drop.ncllc.workers.dev');

    const pre = (origin: string) => SELF.fetch(`${BASE}/v1/drops/x`, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT' } });
    const good = await pre(BASE);
    expect(good.status).toBe(204);
    expect(good.headers.get('Access-Control-Allow-Origin')).toBe(BASE);
    expect(good.headers.get('Access-Control-Allow-Headers')).toContain('X-Meta');
    const bad = await pre('https://evil.example');
    expect(bad.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(bad.headers.get('Access-Control-Allow-Methods')).toBeNull();
  });

  it('405 for a known path with the wrong method', async () => {
    expect((await call('PATCH', '/v1/macs')).status).toBe(405);
  });

  it('logs only request id, route, status and bytes: never tokens, names or bodies', async () => {
    const spy = vi.spyOn(console, 'log');
    const mac = await newMac('Very Private Mac');
    const p = await pairPhone(mac, 'Very Private Phone');
    await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret });
    const lines = spy.mock.calls.map((c) => c.join(' '));
    spy.mockRestore();
    expect(lines.length).toBeGreaterThanOrEqual(4);
    const all = lines.join('\n');
    for (const secret of [mac.mac_secret, p.phone_token, 'Very Private', mac.mac_id, p.phone_id]) expect(all).not.toContain(secret);
    for (const l of lines) expect(Object.keys(JSON.parse(l)).sort()).toEqual(['in', 'mode', 'out', 'rid', 'route', 'status']);
    expect(lines.map((l) => JSON.parse(l).route)).toContain('POST /v1/pair/claim');
  });
});

describe('entry module', () => {
  it('exports only the handler and Durable Object classes (anything else stops workerd from starting)', async () => {
    const mod = await import('../src/index');
    for (const [k, v] of Object.entries(mod)) {
      if (k === 'default') continue;
      expect(typeof v, `export ${k}`).toBe('function');
      expect(/^class\s/.test(Function.prototype.toString.call(v)), `export ${k} is a class`).toBe(true);
    }
  });
});
