// Renders site/assets/og.svg to site/assets/og.png (1200x630) for Open Graph / Twitter cards.
// Uses the Playwright that the extension already depends on: run `npm ci` in extension/ first.
// Usage: node scripts/render-og.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'extension', 'package.json'));
const { chromium } = require('playwright');

const svg = readFileSync(path.join(root, 'site/assets/og.svg'), 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await page.setContent(`<!DOCTYPE html><style>html,body{margin:0;background:#1A1C21}svg{display:block}</style>${svg}`);
await page.screenshot({ path: path.join(root, 'site/assets/og.png'), type: 'png' });
await browser.close();
console.log('wrote site/assets/og.png');
