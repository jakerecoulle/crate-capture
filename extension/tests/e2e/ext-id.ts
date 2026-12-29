// The id Chrome gives an unpacked extension with no manifest key: SHA-256 of its absolute path, first
// 32 hex digits, each mapped 0-f → a-p. The suite asserts it against the service worker's URL.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';

export function unpackedId(dir: string): string {
  const hex = createHash('sha256').update(realpathSync(dir)).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}
