// "Report a problem" on the device (#183): GET /report shows the exact scrubbed report, POST /report/send sends
// it (plus the scrubbed note) to <relay>/v1/reports, and the page shows the id or a plain error. The relay is a
// fake fetch: no network. Device on an ephemeral port (never 47823). Paths and tokens are built at run time.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createDevice } from "../../src/node/device.mjs";
import { createReporter, readTail, reportErrorText } from "../../src/node/report.mjs";
import { hashTitle } from "../../src/node/scrub.mjs";

const who = "zed" + "test";
const fakeHome = "/" + "Users" + "/" + who;
const secretTok = () => crypto.randomBytes(32).toString("base64url");

function fakeRelay(answer = () => ({ status: 201, body: { report_id: "r-abcd1234" } })) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const a = answer(calls.length);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
  };
  return { calls, fetchImpl };
}

function req(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString("utf8") }));
    });
    r.on("error", reject);
    r.end(body);
  });
}
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const previewOf = (html) => JSON.parse(unesc(/<pre id="preview">([\s\S]*?)<\/pre>/.exec(html)[1]));
const tokenOf = (html) => /name="token" value="([^"]+)"/.exec(html)[1];

async function withDevice(fn, { relayUrl = "https://relay.example", answer, logLines } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rep-"));
  const logFile = path.join(root, "device.log");
  const lines = logLines ?? [
    `2026-12-29T10:00:00.000Z INFO device 2.1.0 listening on 127.0.0.1:47823`,
    `2026-12-29T10:00:01.000Z ERROR uncaught: Error: EACCES at ${fakeHome}/Music/crate-capture/drops/Kick Loop.wav`,
    `2026-12-29T10:00:02.000Z WARN relay: Bearer ${secretTok()} refused for ${who}@example.com from 203.0.113.5`,
    `2026-12-29T10:00:03.000Z INFO pair code K7Q-4MZ url https://relay.example/p#c=K7Q4MZ&k=${secretTok()}`,
  ];
  fs.writeFileSync(logFile, lines.join("\n") + "\n");
  const relay = fakeRelay(answer);
  const dev = createDevice({ root, port: 0, statusPollMs: 0, allowedOrigins: [], relayUrl: null, logFile, lomSend: () => {},
    reportOpts: { relayUrl, fetchImpl: relay.fetchImpl, osInfo: { platform: "darwin", release: "25.5.0", arch: "arm64", macos: "26.2" }, secrets: [fakeHome, who] } });
  const port = await dev.start();
  try { await fn({ dev, port, relay, logFile }); } finally { await dev.stop(); }
}

const sameOrigin = (port) => ({ Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/x-www-form-urlencoded" });

test("GET /report shows the exact scrubbed report; Send posts it plus the scrubbed note and shows the id", async () => {
  await withDevice(async ({ dev, port, relay }) => {
    // a failed drop and its title, as ingest reports them
    dev.reporter.onIngestState({ id: "d1", state: "saving", title: "Kick Loop" });
    dev.reporter.onIngestState({ id: "d1", state: "done", title: "Kick Loop", body: { code: "LIVE_BUSY", message: "Live didn't answer." } });
    const g = await req(port, "GET", "/report", { headers: { "Sec-Fetch-Site": "none" } });
    assert.equal(g.status, 200);
    assert.match(g.headers["content-security-policy"], /frame-ancestors 'none'/);
    for (const bad of [who, "example.com", "203.0.113.5", "K7Q", "Kick Loop"]) assert.ok(!g.text.includes(bad), `page leaks ${bad}`);
    const preview = previewOf(g.text);
    assert.equal(preview.source, "device");
    assert.equal(preview.versions.app, dev.status().device_version);
    assert.deepEqual(preview.os, { platform: "darwin", release: "25.5.0", arch: "arm64", macos: "26.2" });
    assert.equal(preview.errors[0].code, "LIVE_BUSY");
    assert.ok(Number.isFinite(preview.errors[0].ms));
    assert.equal(preview.log_tail.length, 4);
    assert.ok(preview.log_tail[1].includes("<path>"));
    assert.ok(preview.log_tail[3].includes("https://relay.example/p?<q>"));
    assert.ok(!JSON.stringify(preview).includes("Kick"));

    const note = `It failed on "Kick Loop" — my folder is ${fakeHome}/Music, email ${who}@example.com`;
    const p = await req(port, "POST", "/report/send", { headers: sameOrigin(port), body: new URLSearchParams({ token: tokenOf(g.text), note }).toString() });
    assert.equal(p.status, 200);
    assert.match(p.text, /<p class="id" id="report-id">r-abcd1234<\/p>/);
    assert.equal(relay.calls.length, 1);
    assert.equal(relay.calls[0].url, "https://relay.example/v1/reports");
    const sent = relay.calls[0].body;
    const { note: sentNote, ...rest } = sent;
    const { note: _n, ...shown } = preview;
    assert.deepEqual(rest, shown, "what is sent is exactly what the page showed, plus the note");
    for (const bad of [who, "example.com", "Kick Loop"]) assert.ok(!sentNote.includes(bad), `note leaks ${bad}`);
    assert.ok(sentNote.includes(hashTitle("Kick Loop")));
    // the token is single use
    const again = await req(port, "POST", "/report/send", { headers: sameOrigin(port), body: new URLSearchParams({ token: tokenOf(g.text), note: "x" }).toString() });
    assert.equal(again.status, 403);
    assert.equal(relay.calls.length, 1);
  });
});

test("errors in plain words: REPORTS_OFF says reports are turned off; rate limit; network", async () => {
  const answers = [{ status: 503, body: { code: "REPORTS_OFF", message: "Reports are turned off on this relay" } },
    { status: 429, body: { code: "RATE_LIMITED", retry_after: 100 } }, new Error("ECONNREFUSED")];
  await withDevice(async ({ port }) => {
    const expect = [[503, "Reports are turned off"], [502, "Too many reports today"], [502, "Couldn&#39;t reach the relay"]];
    for (const [status, text] of expect) {
      const g = await req(port, "GET", "/report");
      const p = await req(port, "POST", "/report/send", { headers: sameOrigin(port), body: `token=${tokenOf(g.text)}&note=hi` });
      assert.equal(p.status, status);
      assert.ok(p.text.includes(`id="report-error">${text}`), p.text.slice(-600));
    }
  }, { answer: (n) => answers[n - 1] });
});

test("relay_url off: the page says reports are turned off and Send is disabled; a POST sends nothing", async () => {
  await withDevice(async ({ port, relay }) => {
    const g = await req(port, "GET", "/report");
    assert.match(g.text, /Reports are turned off/);
    assert.match(g.text, /type="submit" disabled/);
    const p = await req(port, "POST", "/report/send", { headers: sameOrigin(port), body: `token=${tokenOf(g.text)}` });
    assert.equal(p.status, 503);
    assert.equal(relay.calls.length, 0);
  }, { relayUrl: null });
});

test("cross-site requests are refused: wrong Host, foreign Origin, missing Origin on POST, cross-site fetch", async () => {
  await withDevice(async ({ port, relay }) => {
    assert.equal((await req(port, "GET", "/report", { headers: { Host: "evil.example" } })).status, 403);
    assert.equal((await req(port, "GET", "/report", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await req(port, "GET", "/report", { headers: { Origin: "https://evil.example" } })).status, 403);
    const g = await req(port, "GET", "/report");
    const body = `token=${tokenOf(g.text)}&note=x`;
    assert.equal((await req(port, "POST", "/report/send", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body })).status, 403);
    assert.equal((await req(port, "POST", "/report/send", { headers: { ...sameOrigin(port), Origin: "https://evil.example" }, body })).status, 403);
    assert.equal((await req(port, "POST", "/report/send", { headers: { ...sameOrigin(port), "Content-Type": "text/plain" }, body })).status, 415);
    assert.equal((await req(port, "POST", "/report/send", { headers: sameOrigin(port), body: "token=nope" })).status, 403);
    assert.equal(relay.calls.length, 0);
    assert.equal((await req(port, "GET", "/report/other")).status, 404);
  });
});

test("readTail: last lines only, bounded read, missing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tail-"));
  const f = path.join(dir, "device.log");
  fs.writeFileSync(f, Array.from({ length: 5000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") + "\n");
  const t = readTail(f, 200);
  assert.equal(t.length, 200);
  assert.ok(t.at(-1).startsWith("line 4999"));
  assert.deepEqual(readTail(path.join(dir, "missing.log")), []);
  assert.deepEqual(readTail(null), []);
});

test("reporter: keeps the last 20 outcomes; error copy covers every code", async () => {
  const r = createReporter({ relayUrl: null, deviceVersion: "9.9.9", osInfo: {}, secrets: [] });
  for (let i = 0; i < 30; i++) {
    r.onIngestState({ id: `d${i}`, state: "saving" });
    r.onIngestState({ id: `d${i}`, state: "done", body: i % 2 ? { state: "placed" } : { code: "SILENT" } });
  }
  assert.equal(r.state().outcomes.length, 20);
  assert.equal(r.state().errors.length, 15);
  const rep = await r.build();
  assert.equal(rep.versions.app, "9.9.9");
  assert.equal(rep.status.relay_set_up, false);
  for (const code of ["REPORTS_OFF", "NO_RELAY", "RATE_LIMITED", "RELAY_PAUSED", "NETWORK", "REPORTS_FAILED", "WHATEVER"]) {
    const [title, line] = reportErrorText({ code });
    assert.ok(title && line);
  }
  assert.equal(reportErrorText({ code: "REPORTS_OFF" })[0], "Reports are turned off");
});
