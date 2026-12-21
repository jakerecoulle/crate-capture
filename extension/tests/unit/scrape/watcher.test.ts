// @vitest-environment jsdom
// F10-T01..T13, T20, R02, R03, S02: TrackWatcher on SYNTHETIC fixtures with fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scrape, TrackWatcher } from '../../../lib/scrape';
import type { TimelineMessage } from '../../../lib/meta';
import { load, URL_ } from './helpers';

let doc: Document;
let sent: TimelineMessage[];
let w: TrackWatcher;
const snap = () => scrape(doc, URL_);
const poke = () => w.poke(snap);
const settleAll = () => vi.advanceTimersByTime(1000);
const tracks = () => sent.map((m) => m.event.youtube_id);

/** What Samplette's SPA "next sample" does to the DOM (synthetic). */
function nextSample(id: string, title: string, artist: string, opts: { key?: string; tempo?: string; start?: number } = {}) {
  doc.querySelector('iframe.yt-embed')!.setAttribute('src', `https://www.youtube.com/watch?v=VIDEO_ID != null ? `&start=${opts.start}` : ''}`);
  doc.querySelector('.sample-player .sample-title')!.textContent = title;
  doc.querySelector('.sample-player .sample-artist')!.textContent = artist;
  const dlg = doc.querySelector('.metadata-dialog');
  if (dlg && (opts.key || opts.tempo)) {
    const dds = dlg.querySelectorAll('dd');
    if (opts.key) dds[0].textContent = opts.key;
    if (opts.tempo) dds[1].textContent = opts.tempo;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  doc = load('p1-full.html');
  sent = [];
  w = new TrackWatcher({ send: (m) => sent.push(m) });
});
afterEach(() => vi.useRealTimers());

describe('track events', () => {
  it('T02: one event at load, carrying the block', () => {
    poke();
    poke();
    settleAll();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'timeline', event: { kind: 'track', youtube_id: 'aB3dE5gH7jK', title: 'Sunday Morning Dust', artist: 'The Velvet Static' } });
    expect(sent[0].samplette).toMatchObject({ key: 'D minor', tempo: 85, warnings: [] });
  });

  it('T01: an SPA next-sample emits exactly one track event with the new id', () => {
    poke();
    settleAll();
    nextSample('Zx_9-YwVu8t', 'Rain On The Corner Store', 'Lena Okafor Quartet', { key: 'A minor', tempo: '92' });
    history.pushState({}, '', '/next');
    poke();
    settleAll();
    expect(tracks()).toEqual(['aB3dE5gH7jK', 'Zx_9-YwVu8t']);
    expect(sent[1].samplette).toMatchObject({ title: 'Rain On The Corner Store', key: 'A minor', tempo: 92, warnings: [] });
  });

  it('T03: DOM churn without a track change -> zero new events', () => {
    poke();
    settleAll();
    for (let i = 0; i < 200; i++) {
      doc.querySelector('.history')!.append(doc.createElement('span'));
      poke();
      vi.advanceTimersByTime(20);
    }
    settleAll();
    expect(sent).toHaveLength(1);
  });

  it('T04: a burst of mutations in 50 ms gives one event, decided within 250 ms (A3 guard)', () => {
    poke();
    settleAll();
    nextSample('Zx_9-YwVu8t', 'Rain On The Corner Store', 'Lena Okafor Quartet');
    for (let i = 0; i < 5; i++) {
      poke();
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(w.debounceMs + w.holdMs - 50 + 1);
    expect(sent).toHaveLength(2);
    expect(w.debounceMs + w.holdMs).toBeLessThan(250);
  });

  it('T05: A->B->C within 300 ms: final C never lost, no duplicates', () => {
    poke();
    settleAll();
    nextSample('Zx_9-YwVu8t', 'B', 'b');
    poke();
    vi.advanceTimersByTime(30);
    nextSample('Qw12er34Ty5', 'C', 'c');
    poke();
    settleAll();
    expect(tracks().at(-1)).toBe('Qw12er34Ty5');
    expect(new Set(tracks()).size).toBe(tracks().length);
  });

  it('T06/T07: replay of the same id -> nothing; back to an earlier id -> one event', () => {
    poke();
    settleAll();
    poke();
    settleAll();
    expect(sent).toHaveLength(1);
    nextSample('Zx_9-YwVu8t', 'B', 'b');
    poke();
    settleAll();
    nextSample('aB3dE5gH7jK', 'Sunday Morning Dust', 'The Velvet Static');
    poke();
    settleAll();
    expect(tracks()).toEqual(['aB3dE5gH7jK', 'Zx_9-YwVu8t', 'aB3dE5gH7jK']);
  });

  it('T08/B1: same embed id, new title (loadVideoById) -> a NEW track with youtube_id null + META_INCOMPLETE; never A\'s id on B', () => {
    poke();
    settleAll();
    doc.querySelector('.sample-player .sample-title')!.textContent = 'Second Song';
    doc.querySelector('.sample-player .sample-artist')!.textContent = 'Second Artist';
    poke();
    settleAll();
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toEqual({ kind: 'track', youtube_id: null, title: 'Second Song', artist: 'Second Artist' });
    expect(sent[1].samplette!.youtube_id).toBeNull();
    expect(sent[1].samplette!.warnings).toContain('META_INCOMPLETE');
    expect(w.observations.title_changes_same_id).toBe(1);
    // further churn under the same stale src: no more events
    poke();
    settleAll();
    expect(sent).toHaveLength(2);
    // the embed later shows B's real id: same track, block gets the id, event stays frozen
    doc.querySelector('iframe.yt-embed')!.setAttribute('src', 'https://www.youtube.com/watch?v=VIDEO_ID');
    poke();
    settleAll();
    expect(sent).toHaveLength(3);
    expect(sent[2].event).toEqual(sent[1].event);
    expect(sent[2].samplette!.youtube_id).toBe('Zx_9-YwVu8t');
    expect(sent[2].samplette!.warnings).not.toContain('META_INCOMPLETE');
  });

  it('B1: only the artist changes under the same id -> new track', () => {
    poke();
    settleAll();
    doc.querySelector('.sample-player .sample-artist')!.textContent = 'Someone Else Entirely';
    poke();
    settleAll();
    expect(sent).toHaveLength(2);
    expect(sent[1].event.youtube_id).toBeNull();
  });

  it('B1: a transient empty title/artist under the same id is not a change', () => {
    poke();
    settleAll();
    const t = doc.querySelector('.sample-player .sample-title')!;
    t.textContent = '';
    poke();
    vi.advanceTimersByTime(w.debounceMs + 10);
    t.textContent = 'Sunday Morning Dust';
    poke();
    settleAll();
    for (const m of sent) expect(m.event).toEqual(sent[0].event); // block refreshes only, no new boundary
    expect(sent.at(-1)!.samplette).toStrictEqual(sent[0].samplette);
  });

  it('B2: a YouTube link elsewhere on the page never becomes the id', () => {
    doc.querySelector('iframe.yt-embed')!.remove();
    const a = doc.createElement('a');
    a.href = 'https://www.youtube.com/watch?v=VIDEO_ID';
    doc.querySelector('.history')!.append(a);
    const inPlayer = doc.createElement('a');
    inPlayer.href = 'https://www.youtube.com/watch?v=VIDEO_ID';
    doc.querySelector('.sample-info')!.append(inPlayer);
    poke();
    settleAll();
    expect(sent).toHaveLength(1);
    expect(sent[0].event.youtube_id).toBeNull();
  });

  it('T12: id not in the DOM yet -> waits; if it never comes emits youtube_id null + warning; a late id only refreshes', () => {
    doc.querySelector('iframe.yt-embed')!.remove();
    poke();
    settleAll();
    expect(sent).toHaveLength(1);
    expect(sent[0].event.youtube_id).toBeNull();
    expect(sent[0].samplette!.warnings).toContain('no_youtube_id');
    const f = doc.createElement('iframe');
    f.className = 'yt-embed';
    f.setAttribute('src', 'https://www.youtube.com/watch?v=VIDEO_ID');
    doc.querySelector('.video-wrapper')!.append(f);
    poke();
    settleAll();
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toEqual(sent[0].event);
    expect(sent[1].samplette!.youtube_id).toBe('aB3dE5gH7jK');
  });

  it('T12b: id arrives within the hold -> a single event that has the id', () => {
    const f = doc.querySelector('iframe.yt-embed')!;
    f.remove();
    poke();
    vi.advanceTimersByTime(w.debounceMs + 10);
    doc.querySelector('.video-wrapper')!.append(f);
    settleAll();
    expect(tracks()).toEqual(['aB3dE5gH7jK']);
  });

  it('p7 page with no player: no event (I04: never fabricates a track)', () => {
    doc = load('p7-empty-no-player.html');
    poke();
    settleAll();
    expect(sent).toEqual([]);
  });

  it('B3: a non-player page with a heading is never a track; leaving the player to it sends "left"', () => {
    doc = load('p9-non-player-heading.html');
    poke();
    settleAll();
    expect(sent).toEqual([]);
    doc = load('p1-full.html');
    poke();
    settleAll();
    doc = load('p9-non-player-heading.html');
    poke();
    settleAll();
    expect(sent.map((m) => m.event)).toEqual([
      { kind: 'track', youtube_id: 'aB3dE5gH7jK', title: 'Sunday Morning Dust', artist: 'The Velvet Static' },
      { kind: 'track', youtube_id: null, title: null, artist: null },
    ]);
    expect(sent[1].samplette!.warnings).toEqual(['no_sample_loaded']);
  });
});

describe('leaving and staleness', () => {
  it('T20/R12: routing out of the player replaces the block with an empty one', () => {
    poke();
    settleAll();
    doc.querySelector('.sample-player')!.remove();
    doc.querySelector('.metadata-dialog')!.remove();
    poke();
    settleAll();
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toEqual({ kind: 'track', youtube_id: null, title: null, artist: null });
    expect(sent[1].samplette).toMatchObject({ youtube_id: null, key: null, tempo: null, warnings: ['no_sample_loaded'] });
    expect(sent[1].samplette!.page_url).toBe('https://samplette.io/');
  });

  it('pagehide (leave) sends the empty block at once, only once', () => {
    poke();
    settleAll();
    w.leave('https://samplette.io/');
    w.leave('https://samplette.io/');
    expect(sent).toHaveLength(2);
    expect(sent[1].samplette!.warnings).toEqual(['no_sample_loaded']);
  });

  it('a loading state (player present, nothing in it) emits nothing', () => {
    poke();
    settleAll();
    doc.querySelector('.sample-player .sample-title')!.remove();
    doc.querySelector('iframe.yt-embed')!.remove();
    doc.querySelector('.sample-player .sample-artist')!.remove();
    poke();
    settleAll();
    expect(sent).toHaveLength(1);
  });

  it('R02: id changed but the title is still the previous one -> no stale title/key/tempo, meta_inconsistent', () => {
    poke();
    settleAll();
    doc.querySelector('iframe.yt-embed')!.setAttribute('src', 'https://www.youtube.com/watch?v=VIDEO_ID');
    poke();
    settleAll(); // the title never caught up within the hold
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toEqual({ kind: 'track', youtube_id: 'Zx_9-YwVu8t', title: null, artist: null });
    expect(sent[1].samplette).toMatchObject({ title: null, artist: null, key: null, tempo: null, year: null });
    expect(sent[1].samplette!.warnings).toContain('meta_inconsistent');
    // the DOM catches up 300 ms later: the block is refreshed, the event stays frozen
    nextSample('Zx_9-YwVu8t', 'Rain On The Corner Store', 'Lena Okafor Quartet', { key: 'A minor', tempo: '92' });
    poke();
    settleAll();
    expect(sent).toHaveLength(3);
    expect(sent[2].event).toEqual(sent[1].event);
    expect(sent[2].samplette).toMatchObject({ title: 'Rain On The Corner Store', key: 'A minor', tempo: 92, warnings: [] });
  });

  it('R02: title catching up within the hold gives one clean event', () => {
    poke();
    settleAll();
    doc.querySelector('iframe.yt-embed')!.setAttribute('src', 'https://www.youtube.com/watch?v=VIDEO_ID');
    poke();
    vi.advanceTimersByTime(w.debounceMs + 10);
    nextSample('Zx_9-YwVu8t', 'Rain On The Corner Store', 'Lena Okafor Quartet', { key: 'A minor', tempo: '92' });
    settleAll();
    expect(sent).toHaveLength(2);
    expect(sent[1].samplette).toMatchObject({ title: 'Rain On The Corner Store', key: 'A minor', warnings: [] });
  });

  it('R03: Metadata dialog left over from the previous track -> key/tempo null + key_stale/tempo_stale, until it changes', () => {
    poke();
    settleAll();
    nextSample('Zx_9-YwVu8t', 'Rain On The Corner Store', 'Lena Okafor Quartet'); // dialog untouched: still D minor / 85
    poke();
    settleAll();
    expect(sent[1].samplette).toMatchObject({ key: null, tempo: null });
    expect(sent[1].samplette!.warnings).toEqual(['key_stale', 'tempo_stale']);
    const dds = doc.querySelectorAll('.metadata-dialog dd');
    dds[0].textContent = 'A minor';
    dds[1].textContent = '92 BPM';
    poke();
    settleAll();
    expect(sent.at(-1)!.samplette).toMatchObject({ key: 'A minor', tempo: 92, warnings: [] });
    expect(sent.at(-1)!.event).toEqual(sent[1].event);
  });

  it('R03: a re-rendered dialog with the same key is trusted (different node)', () => {
    poke();
    settleAll();
    nextSample('Zx_9-YwVu8t', 'Rain On The Corner Store', 'Lena Okafor Quartet');
    const old = doc.querySelector('.metadata-dialog')!;
    old.replaceWith(old.cloneNode(true));
    poke();
    settleAll();
    expect(sent[1].samplette).toMatchObject({ key: 'D minor', tempo: 85, warnings: [] });
  });

  it('S02: a seek by embed reload (same id, new start) is observed, adds seek_observed, no new boundary', () => {
    const obs: unknown[] = [];
    w = new TrackWatcher({ send: (m) => sent.push(m), onObservation: (o) => obs.push(o) });
    poke();
    settleAll();
    doc.querySelector('iframe.yt-embed')!.setAttribute('src', 'https://www.youtube.com/watch?v=VIDEO_ID');
    poke();
    settleAll();
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toEqual(sent[0].event);
    expect(sent[1].samplette!.warnings).toEqual(['seek_observed']);
    expect(w.observations.seeks).toBe(1);
    expect(obs).toHaveLength(1);
  });

  it('a new track resets seek_observed; the first start= of a track is not a seek', () => {
    poke();
    settleAll();
    nextSample('Zx_9-YwVu8t', 'B', 'b', { key: 'A minor', tempo: '92', start: 12 });
    poke();
    settleAll();
    expect(w.observations.seeks).toBe(0);
    expect(sent[1].samplette!.warnings).toEqual([]);
  });
});

describe('with a real MutationObserver (T13/T14 wiring)', () => {
  it('one event per change, observer callbacks batched', async () => {
    const mo = new MutationObserver(() => poke());
    mo.observe(doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['src', 'href', 'open', 'role'] });
    poke();
    settleAll();
    nextSample('Zx_9-YwVu8t', 'Rain On The Corner Store', 'Lena Okafor Quartet', { key: 'A minor', tempo: '92' });
    await Promise.resolve();
    settleAll();
    await Promise.resolve();
    settleAll();
    mo.disconnect();
    expect(tracks()).toEqual(['aB3dE5gH7jK', 'Zx_9-YwVu8t']);
  });
});
