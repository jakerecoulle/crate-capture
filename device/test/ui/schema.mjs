// A small JSON Schema (2020-12 subset) checker for the contracts/ schemas, so device tests can validate
// what the panel posts and reads (T100) without a dependency. Supports what contracts/schemas use.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONTRACTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../contracts");
const cache = new Map();
function load(file) {
  if (!cache.has(file)) cache.set(file, JSON.parse(fs.readFileSync(path.join(CONTRACTS, "schemas", file), "utf8")));
  return cache.get(file);
}
function resolve(ref, file) {
  const [f, frag = ""] = ref.split("#");
  const target = f ? f : file;
  let node = load(target);
  for (const k of frag.split("/").filter(Boolean)) node = node[k];
  return [node, target];
}
const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
function check(v, s, file, at, errs) {
  if (s === true || s === undefined) return;
  if (s.$ref) { const [n, f] = resolve(s.$ref, file); check(v, n, f, at, errs); }
  if (s.type) {
    const t = typeOf(v), want = [].concat(s.type);
    if (!want.some((w) => w === t || (w === "number" && t === "integer"))) errs.push(`${at}: type ${t} not ${want}`);
  }
  if (s.enum && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) errs.push(`${at}: ${JSON.stringify(v)} not in enum`);
  if (s.const !== undefined && JSON.stringify(s.const) !== JSON.stringify(v)) errs.push(`${at}: not const`);
  if (typeof v === "string") {
    if (s.pattern && !new RegExp(s.pattern, "u").test(v)) errs.push(`${at}: ${v} !~ ${s.pattern}`);
    if (s.minLength !== undefined && v.length < s.minLength) errs.push(`${at}: too short`);
  }
  if (typeof v === "number") {
    if (s.minimum !== undefined && v < s.minimum) errs.push(`${at}: < ${s.minimum}`);
    if (s.maximum !== undefined && v > s.maximum) errs.push(`${at}: > ${s.maximum}`);
    if (s.exclusiveMinimum !== undefined && !(v > s.exclusiveMinimum)) errs.push(`${at}: <= ${s.exclusiveMinimum}`);
    if (!Number.isFinite(v)) errs.push(`${at}: not finite`);
  }
  if (typeOf(v) === "object") {
    for (const r of s.required ?? []) if (!(r in v)) errs.push(`${at}: missing ${r}`);
    for (const [k, sub] of Object.entries(s.properties ?? {})) if (k in v) check(v[k], sub, file, `${at}.${k}`, errs);
  }
  if (Array.isArray(v) && s.items) v.forEach((x, i) => check(x, s.items, file, `${at}[${i}]`, errs));
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) errs.push(`${at}: fewer than ${s.minItems} items`);
    if (s.maxItems !== undefined && v.length > s.maxItems) errs.push(`${at}: more than ${s.maxItems} items`);
  }
  if (typeOf(v) === "object") {
    if (s.additionalProperties === false) for (const k of Object.keys(v)) if (!(k in (s.properties ?? {}))) errs.push(`${at}: extra ${k}`);
    else if (typeof s.additionalProperties === "object") for (const k of Object.keys(v)) if (!(k in (s.properties ?? {}))) check(v[k], s.additionalProperties, file, `${at}.${k}`, errs);
  }
  const sub = (sch) => { const e = []; check(v, sch, file, at, e); return e.length === 0; };
  if (s.allOf) for (const x of s.allOf) check(v, x, file, at, errs);
  if (s.anyOf && !s.anyOf.some(sub)) errs.push(`${at}: anyOf failed`);
  if (s.oneOf && s.oneOf.filter(sub).length !== 1) errs.push(`${at}: oneOf failed`);
  if (s.not && sub(s.not)) errs.push(`${at}: not failed`);
  if (s.if) { if (sub(s.if)) { if (s.then) check(v, s.then, file, at, errs); } else if (s.else) check(v, s.else, file, at, errs); }
}
export function validate(name, value) {
  const file = `${name}.v1.json`;
  const errs = [];
  check(value, load(file), file, name, errs);
  return errs;
}
export function examples(kind, prefix) {
  const dir = path.join(CONTRACTS, "examples", kind);
  return fs.readdirSync(dir).filter((f) => f.startsWith(prefix + ".")).map((f) => ({ file: f, json: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) }));
}
