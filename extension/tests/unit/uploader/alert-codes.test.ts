// The extension's alert code list: every code raised as an alert condition or a dead-letter notification is
// listed, and every listed code is UPPER_SNAKE (review N1 ruling: register STATUS_UNAVAILABLE).
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALERT_CODE_PATTERN, ALERT_CODES, type AlertCode } from '../../../lib/alert-codes';
import type { CaptureFailureCode } from '../../../lib/capture-guard';
import { SERVICE_UNREACHABLE } from '../../../lib/upload-health';
import { OUTBOX_FAILED } from '../../../lib/uploader';

const ROOT = resolve(import.meta.dirname, '../../..');
const files = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(ROOT, dir, e.name)] : [],
  );

// Compile-time: every capture failure code is an alert code.
const _captureCodesListed: AlertCode = '' as CaptureFailureCode;
void _captureCodesListed;

describe('alert code list', () => {
  it('every listed code is UPPER_SNAKE', () => {
    for (const c of Object.keys(ALERT_CODES)) expect(c).toMatch(ALERT_CODE_PATTERN);
  });
  it('lists the service and outbox conditions', () => {
    for (const c of [SERVICE_UNREACHABLE, OUTBOX_FAILED, 'STATUS_UNAVAILABLE', 'SILENT_CAPTURE']) expect(ALERT_CODES).toHaveProperty(c);
  });
  it('every literal code passed to raise()/raiseAlert() or declared as an alert/dead-letter code is listed', () => {
    const found = new Set<string>();
    for (const f of [...files('entrypoints'), ...files('lib')]) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/\b(?:raise|raiseAlert)\(\s*'([A-Z][A-Z0-9_]+)'/g)) found.add(m[1]);
      for (const m of src.matchAll(/:\s*AlertCode\s*=\s*'([A-Z][A-Z0-9_]+)'/g)) found.add(m[1]);
      // dead-letter codes the uploader makes itself (service codes come from error.v1 and are not ours)
      if (f.endsWith('uploader.ts')) for (const m of src.matchAll(/code: '([A-Z][A-Z0-9_]+)', message/g)) found.add(m[1]);
    }
    expect(found.size).toBeGreaterThan(2);
    for (const c of found) expect(ALERT_CODES, `${c} is raised but not in lib/alert-codes.ts`).toHaveProperty(c);
  });
});
