// Shared helpers for the F10 tests. All fixtures are SYNTHETIC (see tests/fixtures/pages/README.md).
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';

export const PAGES = resolve(import.meta.dirname, '../../fixtures/pages');
export const URL_ = 'https://samplette.io/#player';
export const NOW = new Date('2026-12-21T00:00:00Z');

export function load(name: string): Document {
  return new JSDOM(readFileSync(join(PAGES, name), 'utf8'), { url: 'https://samplette.io/' }).window.document;
}
export function expected(name: string): unknown {
  return JSON.parse(readFileSync(join(PAGES, name.replace(/\.html$/, '.expected.json')), 'utf8'));
}
export const FIXTURES = readdirSync(PAGES).filter((f) => f.endsWith('.html')).sort();
export const SPEC_FIVE = ['p1-full.html', 'p2-no-keytempo.html', 'p3-no-year.html', 'p4-unicode.html', 'p5-metadata-dialog-closed.html'];
