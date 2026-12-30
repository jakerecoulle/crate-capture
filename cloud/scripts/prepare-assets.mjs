// Fills cloud/.assets with the PWA build (../phone/dist) or, if it is not built yet, the placeholder.
// Never writes into phone/.
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(here, '.assets');
const pwa = join(here, '..', 'phone', 'dist');
const src = existsSync(join(pwa, 'index.html')) ? pwa : join(here, 'placeholder');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(src, out, { recursive: true });
console.log(`assets: ${src === pwa ? 'phone/dist' : 'placeholder'} -> .assets`);
