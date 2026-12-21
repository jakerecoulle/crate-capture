// capture-meta/1 against F0's JSON Schema (contracts/ at the repo root, or CONTRACTS_DIR).
// Skipped until F0's contracts/ is merged into the branch.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020';
import { buildCaptureMeta } from '../../lib/meta';
import { uuidv7 } from '../../lib/uuidv7';

const DIR = process.env.CONTRACTS_DIR ?? resolve(import.meta.dirname, '../../../contracts');
const have = existsSync(join(DIR, 'schemas/capture-meta.v1.json'));

describe.skipIf(!have)('capture-meta/1 contract', () => {
  const load = (p: string) => JSON.parse(readFileSync(join(DIR, p), 'utf8'));
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  // describe bodies run even when skipped: only touch the files when they exist.
  if (have) ajv.addSchema(load('schemas/common.v1.json'));
  const validate = have ? ajv.compile(load('schemas/capture-meta.v1.json')) : Object.assign(() => false, { errors: null });
  const SR = 44100;
  const base = {
    captureId: uuidv7(),
    capturedAt: new Date(),
    sha256: 'ab'.repeat(32),
    sampleRate: SR,
    channels: 2,
    bufferStart: 0,
    bufferEnd: 10 * SR,
    region: { inFrame: 2 * SR, outFrame: 6 * SR, markedWith: 'hotkey' as const, clamped: false },
    events: [],
    droppedQuanta: 0,
    peak: 0.5,
    tabMuted: false,
  };
  const ok = (m: unknown) => {
    const v = validate(m);
    return v ? true : JSON.stringify(validate.errors);
  };

  it('first capture on a non-Samplette tab', () => expect(ok(buildCaptureMeta(base))).toBe(true));
  it('wrapped buffer, clamped start, absolute timeline, Samplette block', () => {
    const start = 30 * SR;
    const m = buildCaptureMeta({
      ...base,
      bufferStart: start,
      bufferEnd: start + 180 * SR,
      region: { inFrame: start, outFrame: start + 180 * SR, markedWith: 'global_hotkey', clamped: true },
      events: [
        { kind: 'track', youtube_id: 'a', title: 'A', artist: null, absFrame: 0 },
        { kind: 'track', youtube_id: 'b', title: 'B', artist: 'X', absFrame: start + 5 * SR },
      ],
      samplette: { page_url: 'https://samplette.io/', title: 'B', artist: 'X', year: null, youtube_id: 'b', key: 'D minor', tempo: 85, scraper_version: 1, warnings: [] },
    });
    expect(ok(m)).toBe(true);
  });
  it('last30 and a silent capture', () =>
    expect(ok(buildCaptureMeta({ ...base, region: { ...base.region, markedWith: 'last30' }, peak: 0, tabMuted: true }))).toBe(true));
  it('every valid example passes and every invalid one fails (same validator)', () => {
    for (const f of readdirSync(join(DIR, 'examples/valid')).filter((f) => f.startsWith('capture-meta.')))
      expect(ok(load(`examples/valid/${f}`)), f).toBe(true);
    for (const f of readdirSync(join(DIR, 'examples/invalid')).filter((f) => f.startsWith('capture-meta.')))
      expect(validate(load(`examples/invalid/${f}`)), f).toBe(false);
  });
});
