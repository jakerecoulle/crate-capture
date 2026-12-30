// After vite build: the pair page /p is the same app. Static hosts (Cloudflare assets with
// html_handling "auto-trailing-slash") serve /p from p.html. Also writes BUILD (content hash) so the
// device can show "PWA build a1b2c3" (relay.md §4).
import { copyFileSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';

const dist = new URL('../dist/', import.meta.url).pathname;
copyFileSync(join(dist, 'index.html'), join(dist, 'p.html'));

const files = [];
const walk = (d) => readdirSync(d).forEach((f) => { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); });
walk(dist);
const h = createHash('sha256');
for (const f of files.filter((f) => !f.endsWith('BUILD')).sort()) h.update(relative(dist, f)).update(readFileSync(f));
const build = h.digest('hex').slice(0, 12);
writeFileSync(join(dist, 'BUILD'), build + '\n');
console.log(`phone/dist: ${files.length} files, build ${build}`);
