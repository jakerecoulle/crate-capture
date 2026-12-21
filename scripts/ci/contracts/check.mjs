// F1 / F0 follow-up X01: validate every contract example with Node ajv (draft 2020-12, ajv default strictness).
// Verdicts must match the folder: valid/ passes, invalid/ fails. A mismatch means the Node consumers
// (extension, device) would disagree with the Python service.
import Ajv2020 from 'ajv/dist/2020.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../../../contracts');
const json = (p) => JSON.parse(readFileSync(p, 'utf8'));
const list = (d) => readdirSync(d).filter((f) => f.endsWith('.json')).sort();

// ajv defaults: strictSchema on (unknown keywords fail). strictRequired and strictTypes stay off:
// if/then fragments without "type" are legal 2020-12 and the Python suite accepts them.
const ajv = new Ajv2020({ allErrors: true, strictTypes: false });
const schemaFiles = list(join(ROOT, 'schemas'));
for (const f of schemaFiles) ajv.addSchema(json(join(ROOT, 'schemas', f)), f);

let checked = 0;
const bad = [];
for (const kind of ['valid', 'invalid']) {
  for (const f of list(join(ROOT, 'examples', kind))) {
    const schema = `${f.split('.')[0]}.v1.json`;
    const validate = ajv.getSchema(schema);
    if (!validate) { bad.push(`${kind}/${f}: no schema ${schema}`); continue; }
    const ok = validate(json(join(ROOT, 'examples', kind, f)));
    checked++;
    if (ok !== (kind === 'valid')) {
      bad.push(`${kind}/${f}: ajv says ${ok ? 'valid' : 'invalid'} ${ok ? '' : ajv.errorsText(validate.errors)}`);
    }
  }
}
// Compile every schema so a dialect problem in an unexampled schema still fails.
for (const f of schemaFiles) ajv.getSchema(f);

console.log(`ajv 2020-12: ${schemaFiles.length} schemas, ${checked} examples`);
for (const b of bad) console.log(`::error::${b}`);
if (checked === 0) { console.log('::error::no examples found'); process.exit(1); }
process.exit(bad.length ? 1 : 0);
