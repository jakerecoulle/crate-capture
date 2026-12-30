// Report scrubber (#183): hostile inputs. Every path, token and name here is built at run time, so the
// repo holds no personal path or key-shaped string.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  scrubText, scrubReport, hashTitle, MAX_REPORT_CHARS, MAX_LOG_LINES, MAX_NOTE,
} from "../../src/node/scrub.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const U = "/" + "Users";                       // never a literal home path in the repo
const who = "zed" + "test";
const home = `${U}/${who}`;
const tok = (n) => crypto.randomBytes(n).toString("base64url");
const leaks = (out, ...bad) => { for (const b of bad) assert.ok(!out.includes(b), `leaked ${JSON.stringify(b)} in ${JSON.stringify(out)}`); };

test("the cloud and phone copies are byte-identical to the device's", () => {
  const a = fs.readFileSync(path.join(REPO, "device/src/node/scrub.mjs"), "utf8");
  for (const p of ["cloud/src/scrub.mjs", "phone/src/scrub.mjs"]) assert.equal(fs.readFileSync(path.join(REPO, p), "utf8"), a, `${p} differs: copy device/src/node/scrub.mjs`);
});

test("home and absolute paths, in every shape", () => {
  const cases = [
    `uncaught: Error at ${home}/Music/crate-capture/x.mjs:10:5`,
    `at fn (${home}/Library/Application Support/CrateCapture/device.log)`,
    `file=${home}/Desktop/a.wav`,
    `"${home}/Music/crate-capture/drops/a.wav"`,
    `open ~/Music/crate-capture/drops/a.wav failed`,
    `~${who}/Music/x`,
    `C:\\Users\\${who}\\Music\\a.wav`,
    `\\\\nas\\share\\${who}\\a.wav`,
    `file://${home}/a.wav`,
    `/private/var/folders/xy/T/${who}.tmp`,
    `/tmp/${who}`,
    `/Volumes/Samples/${who}/kick.wav`,
    `/home/${who}/x`,
  ];
  for (const c of cases) {
    const out = scrubText(c);
    leaks(out, who, U + "/");
    assert.match(out, /<path>/, c);
  }
});

test("route paths and plain words stay readable", () => {
  for (const keep of ["403 GET /pair: bad Host", "POST /v2/drops 200", "PUT /v1/drops/:drop", "LOM /lom/result", "a/b ratio", "drop 50% done", "state waiting_for_recording", "CLIP_CREATE_FAILED", "2026-12-29T10:11:12.123Z took 12:34:56"]) {
    assert.equal(scrubText(keep), keep);
  }
});

test("emails, IPs and loopback", () => {
  const out = scrubText(`mail ${who}@example.com or a.b+c@sub.example.co.uk from 203.0.113.9 and 2001:db8:85a3:0:0:8a2e:370:7334 and fe80::1%en0 and ::ffff:198.51.100.4 via 127.0.0.1:47823`);
  leaks(out, who, "example.com", "203.0.113.9", "2001:db8", "fe80::1", "198.51.100.4");
  assert.ok(out.includes("127.0.0.1:47823"));
  assert.equal(out.match(/<email>/g).length, 2);
  assert.equal(out.match(/<ip>/g).length, 4);
});

test("bearer and base64url tokens over 20 characters; UUIDs stay", () => {
  const t1 = tok(32), t2 = tok(16), t3 = crypto.randomBytes(32).toString("hex"), short = tok(9);
  const uuid = "0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6a7b";
  const out = scrubText(`Authorization: Bearer ${t1} mac ${t2} sha ${t3} short ${short} drop ${uuid}`);
  leaks(out, t1, t2, t3);
  assert.match(out, /Bearer <token>/);
  assert.ok(out.includes(short), "12-char ids are not tokens");
  assert.ok(out.includes(uuid));
  // a bearer token of any length
  leaks(scrubText(`bearer ${tok(6)}x`), "bearer x");
});

test("URL query strings and fragments (pairing keys) are dropped, the host and path stay", () => {
  const k = tok(32);
  const out = scrubText(`QR https://relay.example/p#c=K7Q4MZ&k=${k}&m=Studio and https://relay.example/v1/x?token=${tok(8)}&a=1`);
  leaks(out, k, "K7Q4MZ", "Studio", "token=");
  assert.ok(out.includes("https://relay.example/p?<q>"));
  assert.ok(out.includes("https://relay.example/v1/x?<q>"));
});

test("pairing codes, dashed and after 'code'", () => {
  const out = scrubText(`code K7Q-4MZ shown; claim {"code":"K7Q4MZ"} code=ABCDEF`);
  leaks(out, "K7Q-4MZ", "K7Q4MZ", "ABCDEF");
  assert.equal(scrubText("PAIR_CODE expired; code: SILENT"), "PAIR_CODE expired; code: SILENT");
});

test("titles become stable short hashes, everywhere they appear", () => {
  const title = "My Secret Bootleg (Remix)";
  const h = hashTitle(title);
  assert.match(h, /^title#[0-9a-z]{7}$/);
  assert.equal(hashTitle(title), h, "stable");
  assert.equal(hashTitle(h), h, "idempotent");
  assert.notEqual(hashTitle("Another"), h);
  const out = scrubText(`placed "${title}" on track 3; ${title}.wav`, { titles: [title, "My"] });
  leaks(out, "Secret Bootleg");
  assert.equal(out.split(h).length - 1, 2);
});

test("caller secrets (user name, computer name) are redacted case-insensitively", () => {
  const out = scrubText(`${who.toUpperCase()}'s MacBook Pro connected`, { secrets: [who, `${who}'s MacBook Pro`] });
  leaks(out.toLowerCase(), who);
  assert.match(out, /<redacted>/);
  // secrets are applied last, so a home path or an email holding the user name is still caught whole
  assert.equal(scrubText(`${who}@example.com ${home}/Music/a.wav`, { secrets: [who, home] }), "<email> <path>");
});

test("scrubbing is idempotent (the relay scrubs again)", () => {
  const raw = `at ${home}/x.mjs ${who}@example.com https://h.example/p#k=${tok(32)} Bearer ${tok(32)} 10.1.2.3 K7Q-4MZ ${tok(30)}`;
  const once = scrubText(raw);
  assert.equal(scrubText(once), once);
  const r = { source: "device", note: raw, log_tail: [raw], errors: [{ code: "SILENT", title: "Song" }] };
  const a = scrubReport(r);
  assert.deepEqual(scrubReport(a), a);
});

test("scrubReport: title keys hashed, secret keys dropped, nothing mutated", () => {
  const secret = tok(32);
  const input = {
    source: "device", versions: { app: "2.1.0" }, note: `see ${home}/x`,
    errors: [{ code: "SILENT", at: "2026-12-29T10:00:00.000Z", title: "Kick Loop", track_name: "Bass" }],
    status: { mac_name: `${who}'s Mac`, phones: 1, phone_token: secret, k_e2e: secret, nested: { Authorization: `Bearer ${secret}` } },
    log_tail: [`INFO hi ${who}@example.com`],
  };
  const copy = structuredClone(input);
  const out = scrubReport(input);
  assert.deepEqual(input, copy, "input untouched");
  const s = JSON.stringify(out);
  leaks(s, secret, who, "Kick Loop", "Bass", "example.com");
  assert.equal(out.errors[0].title, hashTitle("Kick Loop"));
  assert.equal(out.status.phone_token, "<redacted>");
  assert.equal(out.status.phones, 1);
  assert.equal(out.errors[0].code, "SILENT");
});

test("caps: log lines, line length, note, arrays, depth, whole size", () => {
  const big = scrubReport({
    source: "device", note: "n".repeat(10_000),
    log_tail: Array.from({ length: 5000 }, (_, i) => `line ${i} ` + "x".repeat(2000)),
    errors: Array.from({ length: 500 }, () => ({ code: "SILENT" })),
    deep: { a: { b: { c: { d: { e: { f: "too deep" } } } } } },
  });
  assert.ok(big.log_tail.length <= MAX_LOG_LINES);
  assert.ok(big.log_tail.at(-1).startsWith("line 4999"), "keeps the newest lines");
  assert.ok(big.log_tail.every((l) => l.length <= 520));
  assert.ok(big.note.length <= MAX_NOTE + 10);
  assert.equal(big.errors.length, 50);
  assert.ok(JSON.stringify(big).length <= MAX_REPORT_CHARS);
  assert.ok(!JSON.stringify(big).includes("too deep"));
  // a tighter cap drops the oldest log lines first
  const small = scrubReport({ source: "device", log_tail: Array.from({ length: 300 }, (_, i) => `l${i} ${"y".repeat(400)}`) }, { maxChars: 20_000 });
  assert.ok(JSON.stringify(small).length <= 20_000);
  assert.ok(small.log_tail.at(-1).startsWith("l299"));
});

test("hostile input: wrong types, control characters, huge strings, regex bombs, prototype keys", () => {
  assert.equal(scrubText(null), "");
  assert.equal(scrubText(undefined), "");
  assert.equal(scrubText(42), "42");
  assert.ok(!scrubText("a\u0000b").includes("\u0000"));
  const t0 = Date.now();
  scrubText("/".repeat(50_000) + "a".repeat(50_000) + ":".repeat(50_000) + "1.".repeat(20_000) + "~/".repeat(20_000));
  scrubText("a@".repeat(30_000) + "Bearer ".repeat(10_000));
  assert.ok(Date.now() - t0 < 2000, `scrub took ${Date.now() - t0} ms`);
  assert.ok(scrubText("z".repeat(100_000)).length < 4100);
  const proto = scrubReport(JSON.parse('{"__proto__":{"polluted":1},"source":"device","constructor":{"x":1}}'));
  assert.equal({}.polluted, undefined);
  assert.equal(proto.source, "device");
  assert.deepEqual(scrubReport(null), {});
  assert.deepEqual(scrubReport([1, 2]), {});
  assert.deepEqual(scrubReport("str"), {});
  assert.equal(scrubReport({ n: NaN, i: Infinity, f: () => 1 }).n, null);
  assert.equal(scrubReport({ log_tail: "a\nb\n" + home }).log_tail.length, 3, "a string log tail is split into lines");
});
