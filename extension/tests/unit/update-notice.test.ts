// @vitest-environment jsdom
// lib/update-notice (#193): the popup's "Update available" banner, from the device's /v2/status `update` field.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { RELEASES_PAGE, UPDATE_STEPS, updateBannerHtml, updateOf } from '../../lib/update-notice';

const REL = 'https://github.com/jakerecoulle/crate-capture/releases/tag/v2.3.0';

describe('updateOf', () => {
  it('a newer release from the device -> {latest, url}', () => {
    expect(updateOf({ latest: '2.3.0', url: REL })).toEqual({ latest: '2.3.0', url: REL });
  });
  it('null, missing or junk -> no banner', () => {
    for (const u of [null, undefined, {}, 'x', { latest: 2 }, { latest: 'v2.3.0' }, { latest: '2.3.0-rc.1' }, { latest: '<b>' }]) expect(updateOf(u)).toBeNull();
  });
  it('a link that is not this repo\'s release page falls back to the latest release page', () => {
    for (const url of ['https://evil.example/x', 'javascript:alert(1)', 'http://github.com/jakerecoulle/crate-capture/releases/x', 42]) {
      expect(updateOf({ latest: '2.3.0', url })).toEqual({ latest: '2.3.0', url: RELEASES_PAGE });
    }
  });
});

describe('popup banner', () => {
  const popup = fs.readFileSync(path.resolve(__dirname, '../../entrypoints/popup/index.html'), 'utf8');

  it('no update -> nothing shown', () => {
    expect(updateBannerHtml(null)).toBe('');
    expect(updateBannerHtml(undefined)).toBe('');
  });

  it('renders "Update available (v<x>) — Download" with the release link and a How to update disclosure', () => {
    document.body.innerHTML = popup.replace(/^[\s\S]*<body>/, '').replace(/<\/body>[\s\S]*$/, '');
    const el = document.getElementById('update')!;
    expect(el).toBeTruthy();
    expect(el.hidden).toBe(true);
    el.innerHTML = updateBannerHtml({ latest: '2.3.0', url: REL });
    el.hidden = false;
    expect(el.querySelector('.upd-row')!.textContent).toBe('Update available (v2.3.0) — Download');
    const a = el.querySelector<HTMLAnchorElement>('#update-link')!;
    expect(a.href).toBe(REL);
    expect(a.textContent).toBe('Download');
    expect(a.rel).toContain('noopener');
    const how = el.querySelector('details#update-how')!;
    expect(how.querySelector('summary')!.textContent).toBe('How to update');
    expect((how as HTMLDetailsElement).open).toBe(false);
    const steps = [...how.querySelectorAll('li')].map((li) => li.textContent);
    expect(steps).toEqual(UPDATE_STEPS);
    expect(steps.join(' ')).toMatch(/zip.*Music.*chrome:\/\/extensions.*reload.*Live/s);
  });

  it('escapes what it shows', () => {
    const html = updateBannerHtml({ latest: '2.3.0"><script>', url: 'https://x/"onmouseover="y' });
    expect(html).not.toMatch(/<script>|"onmouseover=/);
  });
});
