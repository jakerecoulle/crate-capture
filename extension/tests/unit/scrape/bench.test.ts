// @vitest-environment jsdom
// F10 bench (bench.md). Skipped unless F10_BENCH=1: timings are machine-dependent, not CI assertions.
//   F10_BENCH=1 npx vitest run tests/unit/scrape/bench.test.ts
import { describe, expect, it } from 'vitest';
import { scrape, TrackWatcher } from '../../../lib/scrape';
import type { TimelineMessage } from '../../../lib/meta';
import { load, URL_ } from './helpers';

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const ids = Array.from({ length: 31 }, (_, i) => `vid${String(i).padStart(8, '0')}`);

describe.skipIf(process.env.F10_BENCH !== '1')('F10 bench', () => {
  it('lag: DOM swap -> send(), 30 SPA next-samples, real timers + MutationObserver', async () => {
    const doc = load('p1-full.html');
    let resolveSent: ((m: TimelineMessage) => void) | null = null;
    const w = new TrackWatcher({ send: (m) => resolveSent?.(m) });
    const mo = new MutationObserver(() => w.poke(() => scrape(doc, URL_)));
    mo.observe(doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['src', 'href', 'open', 'role'] });
    const lags: number[] = [];
    let events = 0;
    for (let i = 0; i < ids.length; i++) {
      const p = new Promise<TimelineMessage>((r) => (resolveSent = r));
      const t0 = performance.now();
      doc.querySelector('iframe.yt-embed')!.setAttribute('src', `https://www.youtube.com/watch?v=VIDEO_ID]}?autoplay=1`);
      doc.querySelector('.sample-player .sample-title')!.textContent = `Title ${i}`;
      doc.querySelector('.sample-player .sample-artist')!.textContent = `Artist ${i}`;
      const dds = doc.querySelectorAll('.metadata-dialog dd');
      dds[0].textContent = i % 2 ? 'A minor' : 'C major';
      dds[1].textContent = `${90 + i} BPM`;
      const m = await p;
      events++;
      if (i > 0) lags.push(performance.now() - t0);
      expect(m.event.youtube_id).toBe(ids[i]);
      await new Promise((r) => setTimeout(r, 300)); // quiet: nothing else should be sent
    }
    mo.disconnect();
    console.log(`F10 lag over ${lags.length} swaps: p50 ${pct(lags, 50).toFixed(1)} ms, p95 ${pct(lags, 95).toFixed(1)} ms, max ${Math.max(...lags).toFixed(1)} ms; events ${events}`);
  }, 30000);

  it('scrape() cost on a page with ~5k extra nodes', () => {
    const doc = load('p1-full.html');
    const aside = doc.querySelector('.history ul')!;
    for (let i = 0; i < 2500; i++) {
      const li = doc.createElement('li');
      li.innerHTML = `<span class="sample-title">Old ${i}</span>`;
      aside.append(li);
    }
    const n = doc.getElementsByTagName('*').length;
    for (let i = 0; i < 20; i++) scrape(doc, URL_); // warm-up
    const ts: number[] = [];
    for (let i = 0; i < 200; i++) {
      const t0 = performance.now();
      scrape(doc, URL_);
      ts.push(performance.now() - t0);
    }
    console.log(`F10 scrape cost on ${n} nodes: p50 ${pct(ts, 50).toFixed(3)} ms, p95 ${pct(ts, 95).toFixed(3)} ms`);
  });
});
