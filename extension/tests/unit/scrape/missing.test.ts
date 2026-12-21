// @vitest-environment jsdom
// F10-U20..U32, R07: one missing field at a time -> that field null, exactly one warning; faults never throw.
import { describe, expect, it } from 'vitest';
import { scrape } from '../../../lib/scrape';
import { SELECTORS, type SelectorTable } from '../../../lib/selectors';
import { load, NOW, URL_ } from './helpers';

const full = () => scrape(load('p1-full.html'), URL_, SELECTORS, NOW).meta;

const removals: [string, (d: Document) => void, string][] = [
  ['title', (d) => d.querySelector('.sample-player .sample-title')!.remove(), 'no_title'],
  ['artist', (d) => d.querySelector('.sample-player .sample-artist')!.remove(), 'no_artist'],
  ['year', (d) => d.querySelector('.sample-year')!.remove(), 'no_year'],
  ['youtube_id', (d) => d.querySelector('iframe.yt-embed')!.remove(), 'no_youtube_id'],
  ['key', (d) => { const dt = [...d.querySelectorAll('dt')].find((e) => e.textContent === 'Key')!; dt.nextElementSibling!.remove(); dt.remove(); }, 'no_key'],
  ['tempo', (d) => { const dt = [...d.querySelectorAll('dt')].find((e) => e.textContent === 'Tempo')!; dt.nextElementSibling!.remove(); dt.remove(); }, 'no_tempo'],
];

describe('one missing field at a time (U20-U29)', () => {
  for (const [field, remove, warning] of removals) {
    it(`${field} missing -> null + ${warning} only`, () => {
      const doc = load('p1-full.html');
      remove(doc);
      const m = scrape(doc, URL_, SELECTORS, NOW).meta;
      const want = { ...full(), [field]: null, warnings: [warning] };
      expect(m).toStrictEqual(want);
    });
  }

  it('placeholder text is missing, not a value (U31)', () => {
    const doc = load('p1-full.html');
    doc.querySelector('.sample-player .sample-artist')!.textContent = '  Unknown ';
    doc.querySelector('.sample-year')!.textContent = 'N/A';
    const m = scrape(doc, URL_, SELECTORS, NOW).meta;
    expect(m.artist).toBeNull();
    expect(m.year).toBeNull();
    expect(m.warnings).toEqual(['no_artist', 'no_year']);
  });

  it('unparseable values -> null + <field>_unparsed', () => {
    const doc = load('p1-full.html');
    doc.querySelector('.sample-year')!.textContent = 'c. 1972';
    const dds = doc.querySelectorAll('dd');
    dds[0].textContent = 'Camelot 8A';
    dds[1].textContent = '85,5';
    doc.querySelector('iframe.yt-embed')!.setAttribute('src', 'https://www.youtube.com/watch?v=VIDEO_ID');
    const m = scrape(doc, URL_, SELECTORS, NOW).meta;
    expect([m.year, m.key, m.tempo, m.youtube_id]).toEqual([null, null, null, null]);
    expect(m.warnings).toEqual(['year_unparsed', 'youtube_id_unparsed', 'key_unparsed', 'tempo_unparsed']);
  });

  it('U32: "Artist - Title" split only when no artist node exists', () => {
    const doc = load('p1-full.html');
    doc.querySelector('.sample-player .sample-artist')!.remove();
    doc.querySelector('.sample-player .sample-title')!.textContent = 'The Velvet Static - Sunday Morning Dust - Part 2';
    const m = scrape(doc, URL_, SELECTORS, NOW).meta;
    expect([m.artist, m.title]).toEqual(['The Velvet Static', 'Sunday Morning Dust - Part 2']);
    expect(m.warnings).toEqual(['artist_from_title']);
  });

  it('fallback selectors: h2 title, generic YouTube iframe, label-found year', () => {
    const doc = load('p1-full.html');
    const t = doc.querySelector('.sample-player .sample-title')!;
    t.className = 'renamed';
    doc.querySelector('iframe.yt-embed')!.className = '';
    const y = doc.querySelector('.sample-year')!;
    y.outerHTML = '<li><span>Year</span><span>1972</span></li>';
    const r = scrape(doc, URL_, SELECTORS, NOW);
    expect(r.meta).toStrictEqual(full());
    expect([r.sources.title, r.sources.youtube_id, r.sources.year]).toEqual(['fallback', 'fallback', 'label']);
  });
});

describe('R07: faults never throw', () => {
  const broken = (k: keyof SelectorTable): SelectorTable => ({ ...SELECTORS, [k]: { primary: ['::not a selector(('], fallback: [] } });
  for (const [k, w] of [['title', 'scrape_error:title'], ['artist', 'scrape_error:artist'], ['year', 'scrape_error:year'], ['youtube', 'scrape_error:youtube_id'], ['key', 'scrape_error:key'], ['tempo', 'scrape_error:tempo'], ['dialog', 'scrape_error:dialog'], ['player', 'scrape_error:player']] as const) {
    it(`invalid ${k} selector -> ${w}, other fields still scraped`, () => {
      const m = scrape(load('p1-full.html'), URL_, broken(k), NOW).meta;
      expect(m.warnings).toContain(w);
      if (k !== 'title' && k !== 'player') expect(m.title).toBe('Sunday Morning Dust');
      if (k !== 'youtube' && k !== 'player') expect(m.youtube_id).toBe('aB3dE5gH7jK');
    });
  }
  it('empty document, text-only body, template and detached nodes', () => {
    for (const html of ['', 'just text', '<template><h2 class="sample-title">x</h2></template>', '<main><section class="sample-player"></section></main>']) {
      const doc = new (globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser().parseFromString(html, 'text/html');
      expect(() => scrape(doc, URL_)).not.toThrow();
    }
    expect(() => scrape(null as unknown as Document, URL_)).not.toThrow();
  });
});

describe('review S2: an unrelated dialog is not the Metadata dialog', () => {
  it('cookie modal with role=dialog: key/tempo stay "not loaded", no label scan of it', () => {
    const doc = load('p5-metadata-dialog-closed.html');
    const plain = doc.createElement('div');
    plain.setAttribute('role', 'dialog');
    plain.innerHTML = '<p>We use cookies.</p><button>Accept all</button>';
    doc.body.prepend(plain);
    const m = scrape(doc, URL_, SELECTORS, NOW).meta;
    expect(m.warnings).toEqual(['key_tempo_not_loaded']);
  });
  it('a generic role=dialog that has Key/Tempo labels is used (fallback)', () => {
    const doc = load('p1-full.html');
    doc.querySelector('.metadata-dialog')!.classList.remove('metadata-dialog');
    const m = scrape(doc, URL_, SELECTORS, NOW).meta;
    expect([m.key, m.tempo]).toEqual(['D minor', 85]);
  });
});

describe('review B2: id only from the player embed', () => {
  it('a sidebar YouTube link is ignored while the player loads', () => {
    const doc = load('p1-full.html');
    doc.querySelector('iframe.yt-embed')!.remove();
    doc.querySelector('.history')!.insertAdjacentHTML('beforeend', '<a href="https://www.youtube.com/watch?v=VIDEO_ID">x</a>');
    const m = scrape(doc, URL_, SELECTORS, NOW).meta;
    expect(m.youtube_id).toBeNull();
    expect(m.warnings).toEqual(['no_youtube_id']);
  });
});
