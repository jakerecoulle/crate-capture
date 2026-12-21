// @vitest-environment jsdom
// F10-U01..U10, U34, U07, U08, p6-p8: fixtures -> exact JSON. Fixtures are SYNTHETIC (built without the live site).
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Ajv2020 from 'ajv/dist/2020';
import { scrape } from '../../../lib/scrape';
import { SCRAPER_VERSION, SELECTORS } from '../../../lib/selectors';
import { expected, FIXTURES, load, NOW, SPEC_FIVE, URL_ } from './helpers';

const CONTRACTS = process.env.CONTRACTS_DIR ?? resolve(import.meta.dirname, '../../../../contracts');
if (!existsSync(join(CONTRACTS, 'schemas/capture-meta.v1.json'))) throw new Error(`contracts not found at ${CONTRACTS}`);
const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addSchema(JSON.parse(readFileSync(join(CONTRACTS, 'schemas/common.v1.json'), 'utf8')));
const metaSchema = JSON.parse(readFileSync(join(CONTRACTS, 'schemas/capture-meta.v1.json'), 'utf8'));
const validateBlock = ajv.compile({ ...metaSchema.properties.samplette, $id: 'https://crate-capture.local/schemas/samplette-block.json' });

describe('SYNTHETIC fixtures -> exact expected JSON', () => {
  it('has the five spec fixtures plus p6-p8', () => {
    for (const f of SPEC_FIVE) expect(FIXTURES).toContain(f);
    expect(FIXTURES.length).toBeGreaterThanOrEqual(8);
  });

  for (const f of ['p1-full.html', 'p2-no-keytempo.html', 'p3-no-year.html', 'p4-unicode.html', 'p5-metadata-dialog-closed.html', 'p6-layout-changed.html', 'p7-empty-no-player.html', 'p8-hostile.html', 'p9-non-player-heading.html']) {
    it(`${f}: exact JSON (U01-U05) and schema-valid (U06)`, () => {
      const r = scrape(load(f), URL_, SELECTORS, NOW);
      expect(r.meta).toStrictEqual(expected(f));
      expect(validateBlock(r.meta) ? true : JSON.stringify(validateBlock.errors)).toBe(true);
    });
  }

  it('p1 is complete: no warnings, primary selectors only', () => {
    const r = scrape(load('p1-full.html'), URL_, SELECTORS, NOW);
    expect(r.meta.warnings).toEqual([]);
    expect(r.sources).toEqual({ title: 'primary', artist: 'primary', year: 'primary', youtube_id: 'primary', key: 'label', tempo: 'label' });
    expect(r.playerPresent).toBe(true);
    expect(r.ytStart).toBe(37);
  });

  it('U34: the "recently played" list never supplies the title/artist', () => {
    const doc = load('p1-full.html');
    expect(doc.querySelectorAll('.sample-title').length).toBeGreaterThan(1);
    doc.querySelector('.sample-player .sample-title')!.remove();
    const r = scrape(doc, URL_, SELECTORS, NOW);
    expect(r.meta.title).toBeNull(); // not "Previous Groove (Instrumental)"
    expect(r.meta.warnings).toContain('no_title');
  });

  it('p6 (renamed classes): every field warned plus layout_changed (R01)', () => {
    const r = scrape(load('p6-layout-changed.html'), URL_, SELECTORS, NOW);
    expect(r.meta.warnings).toEqual(['no_title', 'no_artist', 'no_year', 'no_youtube_id', 'no_key', 'no_tempo', 'layout_changed']);
  });

  it('p7 (no player): no player, nothing to emit', () => {
    const r = scrape(load('p7-empty-no-player.html'), URL_, SELECTORS, NOW);
    expect(r.playerPresent).toBe(false);
    expect(r.meta.youtube_id).toBeNull();
    expect(r.meta.title).toBeNull();
  });

  it('p8 (hostile): markup is text, control chars gone, bounded length with a 10 MB text node', () => {
    const doc = load('p8-hostile.html');
    const r = scrape(doc, URL_, SELECTORS, NOW);
    expect(r.meta.title).toBe('<img src=x onerror=alert(1)>Evil <script>alert(2)</script> Title');
    expect(doc.querySelectorAll('.sample-player img, .sample-player script').length).toBe(0);
    doc.querySelector('.sample-player .sample-title')!.textContent = 'x'.repeat(10 * 1024 * 1024);
    const t0 = performance.now();
    const big = scrape(doc, URL_, SELECTORS, NOW);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(big.meta.title!.length).toBe(500);
  });

  it('U07: pure, no DOM mutation, no clicks, no events, no network', () => {
    const doc = load('p1-full.html');
    const before = doc.documentElement.outerHTML;
    const fetchSpy = vi.fn();
    const xhrSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('XMLHttpRequest', xhrSpy);
    const win = doc.defaultView!;
    const click = vi.spyOn(win.HTMLElement.prototype, 'click');
    const dispatch = vi.spyOn(win.EventTarget.prototype, 'dispatchEvent');
    const mo = new win.MutationObserver(() => {});
    mo.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true });
    scrape(doc, URL_, SELECTORS, NOW);
    expect(mo.takeRecords()).toEqual([]);
    expect(doc.documentElement.outerHTML).toBe(before);
    expect(click).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('U08: idempotent', () => {
    const doc = load('p4-unicode.html');
    expect(scrape(doc, URL_, SELECTORS, NOW)).toStrictEqual(scrape(doc, URL_, SELECTORS, NOW));
  });

  it('U09: scraper_version pinned (a selector change must bump it consciously)', () => {
    expect(SCRAPER_VERSION).toBe(2);
  });

  it('U10: one selector table, each field with a primary list', () => {
    expect(Object.keys(SELECTORS).sort()).toEqual(['artist', 'dialog', 'key', 'metadataButton', 'player', 'tempo', 'title', 'year', 'youtube'].sort());
    for (const fs of Object.values(SELECTORS)) expect(fs.primary.length).toBeGreaterThan(0);
    for (const k of ['player', 'title', 'artist', 'year', 'youtube', 'dialog', 'metadataButton'] as const) expect(SELECTORS[k].fallback.length).toBeGreaterThan(0);
  });
});
