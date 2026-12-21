// @vitest-environment jsdom
// F10-I01, I02, E03 (unit part), N01, E02 (source part): F10 output through F3's contract.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Ajv2020 from 'ajv/dist/2020';
import { buildCaptureMeta, isTimelineMessage, normalizeTimeline, type StampedEvent } from '../../../lib/meta';
import { scrape, TrackWatcher } from '../../../lib/scrape';
import type { TimelineMessage } from '../../../lib/meta';
import { load, URL_ } from './helpers';

const ROOT = resolve(import.meta.dirname, '../../..');
const CONTRACTS = process.env.CONTRACTS_DIR ?? resolve(ROOT, '../contracts');
if (!existsSync(join(CONTRACTS, 'schemas/capture-meta.v1.json'))) throw new Error(`contracts not found at ${CONTRACTS}`);

function run(): TimelineMessage[] {
  vi.useFakeTimers();
  let doc = load('p1-full.html');
  const sent: TimelineMessage[] = [];
  const w = new TrackWatcher({ send: (m) => sent.push(m) });
  const poke = () => w.poke(() => scrape(doc, URL_));
  poke();
  vi.advanceTimersByTime(1000);
  doc.querySelector('.sample-player .sample-title')!.textContent = 'Sunday Morning Dust (Remastered)'; // block refresh
  poke();
  vi.advanceTimersByTime(1000);
  doc = load('p3-no-year.html'); // next sample
  poke();
  vi.advanceTimersByTime(1000);
  w.leave(URL_);
  vi.useRealTimers();
  return sent;
}

describe('F10 messages through F3', () => {
  const sent = run();

  it('E03: every message passes F3 isTimelineMessage', () => {
    expect(sent.length).toBe(4);
    for (const m of sent) expect(isTimelineMessage(m)).toBe(true);
  });

  it('I02: normalizeTimeline collapses block refreshes: 3 entries (A, B, left), no false boundary', () => {
    const stamped: StampedEvent[] = sent.map((m, i) => ({ ...m.event, absFrame: 1000 + i * 48000 }));
    const tl = normalizeTimeline(stamped, 0, 10 * 48000);
    expect(tl.map((e) => e.youtube_id)).toEqual(['aB3dE5gH7jK', 'Qw12er34Ty5', null]);
  });

  it('I01: buildCaptureMeta with F10 events and the latest block validates against capture-meta/1', () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    ajv.addSchema(JSON.parse(readFileSync(join(CONTRACTS, 'schemas/common.v1.json'), 'utf8')));
    const validate = ajv.compile(JSON.parse(readFileSync(join(CONTRACTS, 'schemas/capture-meta.v1.json'), 'utf8')));
    for (const m of sent) {
      const meta = buildCaptureMeta({
        captureId: '01900000-0000-7000-8000-000000000000',
        capturedAt: new Date('2026-12-21T00:00:00Z'),
        sha256: 'ab'.repeat(32),
        sampleRate: 48000,
        channels: 2,
        bufferStart: 0,
        bufferEnd: 10 * 48000,
        region: { inFrame: 48000, outFrame: 4 * 48000, markedWith: 'hotkey', clamped: false },
        events: sent.map((x, i) => ({ ...x.event, absFrame: i * 48000 })),
        droppedQuanta: 0,
        peak: 0.5,
        tabMuted: false,
        samplette: m.samplette,
      });
      expect(validate(meta) ? true : JSON.stringify(validate.errors)).toBe(true);
    }
  });
});

describe('N01: no automation in F10 sources (ToS §6)', () => {
  const files = ['lib/scrape.ts', 'lib/selectors.ts', 'entrypoints/samplette.content.ts'];
  const forbidden = [/\.click\s*\(/, /dispatchEvent/, /\bfetch\s*\(/, /XMLHttpRequest/, /window\.open/, /location\.(assign|replace|href\s*=)/, /postMessage/, /\.submit\s*\(/, /setInterval/, /innerHTML\s*=/, /contentWindow|contentDocument/];
  for (const f of files) {
    it(f, () => {
      const src = readFileSync(join(ROOT, f), 'utf8').replace(/\/\/.*$/gm, '');
      for (const re of forbidden) expect(src, `${f} matches ${re}`).not.toMatch(re);
    });
  }
  it('E02 (source): matches only samplette.io and subdomains, top frame', () => {
    const src = readFileSync(join(ROOT, 'entrypoints/samplette.content.ts'), 'utf8');
    expect(src).toMatch(/matches: \['\*:\/\/samplette\.io\/\*', '\*:\/\/\*\.samplette\.io\/\*'\]/);
    expect(src).toMatch(/allFrames: false/);
    expect(src).not.toMatch(/<all_urls>|youtube\.com/);
  });
});
