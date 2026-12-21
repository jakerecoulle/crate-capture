// F17 bench + browser checks for /label (headless Chromium via Playwright). Local only.
//
//   PLAYWRIGHT_NODE_MODULES=<path to a node_modules with playwright> node scripts/bench/label_bench.mjs
//
// Starts scripts/bench/label_bench_server.py (tmp HOME, free port, 10 synthetic click-track clips), labels
// every clip through the page like a user would (mouse clicks only, counted), and checks T07 (Enter never
// saves), T69 (failed save keeps the item, same review_id on retry), T46 (no request leaves 127.0.0.1),
// T47 (XSS title renders as text), T43/T45 (a page on another origin cannot write a review or frame /label).
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const nm = process.env.PLAYWRIGHT_NODE_MODULES || path.join(repo, 'extension/node_modules');
const { chromium } = createRequire(path.join(nm, 'x.js'))('@playwright/test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f17-bench-'));
const srv = spawn('uv', ['run', '--frozen', 'python', path.join(here, 'label_bench_server.py'), tmp], {
  cwd: path.join(repo, 'service'),
  stdio: ['ignore', 'pipe', 'inherit'],
});
const info = await new Promise((resolve, reject) => {
  let buf = '';
  srv.stdout.on('data', (d) => {
    buf += d;
    const i = buf.indexOf('\n');
    if (i >= 0) resolve(JSON.parse(buf.slice(0, i)));
  });
  srv.on('exit', (c) => reject(new Error(`server exited ${c}`)));
});
const BASE = `http://127.0.0.1:${info.port}`;
const truth = Object.fromEntries(info.clips.map((c) => [c.capture_id, c]));
const sql = (q) => execFileSync('sqlite3', ['-readonly', info.db, q]).toString().trim();
const results = { checks: {}, clips: [] };
const check = (name, ok, detail = '') => {
  results.checks[name] = { ok: !!ok, detail };
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};

// a second local origin (the "evil" page)
const evil = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><body>
<iframe id="f" src="${BASE}/label"></iframe>
<audio id="a" src="${BASE}/v1/captures/${info.clips[0].capture_id}/audio/clip"></audio>
<script>
  window.done = (async () => {
    const body = JSON.stringify({review_id: crypto.randomUUID(), capture_id: '${info.clips[0].capture_id}',
      path: null, source: 'label_page', bpm_verdict: 'double', key_verdict: 'skip'});
    const out = {};
    try { await fetch('${BASE}/v1/reviews', {method: 'POST', mode: 'no-cors', headers: {'Content-Type': 'text/plain'}, body}); out.nocors = 'sent'; } catch (e) { out.nocors = String(e); }
    try { const r = await fetch('${BASE}/v1/reviews', {method: 'POST', headers: {'Content-Type': 'application/json'}, body}); out.cors = r.status; } catch (e) { out.cors = 'blocked: ' + e.message; }
    try { const r = await fetch('${BASE}/v1/label/queue'); out.read = r.status; } catch (e) { out.read = 'blocked'; }
    out.audioError = await new Promise((res) => { const a = document.getElementById('a'); a.onerror = () => res(true); a.oncanplay = () => res(false); a.load(); setTimeout(() => res('timeout'), 3000); });
    return out;
  })();
</script></body>`);
});
await new Promise((r) => evil.listen(0, '127.0.0.1', r));
const EVIL = `http://127.0.0.1:${evil.address().port}`;

const browser = await chromium.launch({ headless: true });
try {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const external = [];
  const dialogs = [];
  const posts = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (!['127.0.0.1', 'localhost'].includes(u.hostname) && !u.protocol.startsWith('data') && !u.protocol.startsWith('blob')) external.push(r.url());
    if (r.method() === 'POST' && u.pathname === '/v1/reviews') posts.push(JSON.parse(r.postData()));
  });
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    d.dismiss();
  });

  await page.goto(`${BASE}/label`);
  await page.waitForSelector('#item:not([hidden])');
  const t0 = Date.now();
  let actions = 0;
  const click = async (sel) => {
    actions += 1;
    await page.click(sel);
  };
  const current = () => page.evaluate(() => window.__label.item && window.__label.item.capture_id);
  const n = info.clips.length;
  let failedOnce = false;
  for (let i = 0; i < n; i++) {
    const cid = await current();
    const c = truth[cid];
    const start = Date.now();
    const before = actions;
    await page.waitForTimeout(50); // let an auto-play of the next clip start
    await page.waitForFunction(() => !window.__label.loading);
    if (!(await page.evaluate(() => window.__label.src !== null))) await click('#play');
    await page.waitForFunction(() => window.__label.played === true);
    if (i === 0) {
      // T47: the XSS title (on another item) and this one render as text; T07: Enter on Save never posts
      await click('#bpm-buttons button[data-v="correct"]');
      actions -= 1;
      await page.focus('#save');
      const nPosts = posts.length;
      await page.keyboard.press('Enter');
      await page.keyboard.press(' ');
      await page.waitForTimeout(200);
      check('T07 Enter/Space on a focused Save never posts', posts.length === nPosts && (await current()) === cid);
      await page.click('#clear');
    }
    const shown = c.shown_bpm;
    const bpmSel = Math.abs(c.true_bpm / shown - 1) < 0.02 ? 'correct' : Math.abs(c.true_bpm / (2 * shown) - 1) < 0.02 ? 'double' : 'half';
    await click(`#bpm-buttons button[data-v="${bpmSel}"]`);
    if (c.true_key === c.shown_key) await click('#key-buttons button[data-v="correct"]');
    else if (c.true_key === (await page.evaluate(() => window.__relative))) await click('#key-buttons button[data-v="relative"]');
    else {
      const rel = await page.locator('#key-buttons button[data-v="relative"]').textContent();
      if (rel.includes(c.true_key)) await click('#key-buttons button[data-v="relative"]');
      else {
        actions += 1;
        await page.selectOption('#key-select', c.true_key);
        await click('#key-select-use');
      }
    }
    await click('#db-ok');
    if (i === 2 && !failedOnce) {
      // T69: the network drops the first save
      failedOnce = true;
      await page.route('**/v1/reviews', (route) => route.abort('failed'), { times: 1 });
      const p0 = posts.length;
      await click('#save');
      await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('Not saved'));
      const stayed = (await current()) === cid;
      await click('#save');
      await page.waitForFunction((id) => !window.__label.item || window.__label.item.capture_id !== id, cid);
      const ids = posts.slice(p0).map((b) => b.review_id);
      check('T69 failed save keeps the item and retries with the same review_id', stayed && ids.length === 2 && ids[0] === ids[1], JSON.stringify(ids));
    } else {
      await click('#save');
      await page.waitForFunction((id) => !window.__label.item || window.__label.item.capture_id !== id, cid);
    }
    results.clips.push({ title: c.title, level: c.level, actions: actions - before, ms: Date.now() - start });
  }
  const total = Date.now() - t0;
  await page.waitForSelector('#item[hidden]', { state: 'attached' });
  const perClip = results.clips.map((x) => x.actions);
  results.total_ms = total;
  results.actions = perClip;
  check('T72 <= 6 actions per clip on the happy path', perClip.every((a) => a <= 6), JSON.stringify(perClip));
  check('T46 no request leaves 127.0.0.1', external.length === 0, JSON.stringify(external.slice(0, 3)));
  check('T47 no script ran from a third-party title', dialogs.length === 0, JSON.stringify(dialogs));
  const st = await (await fetch(`${BASE}/v1/status`)).json();
  const q = await (await fetch(`${BASE}/v1/label/queue`)).json();
  check('queue empty after labelling', q.items.length === 0, JSON.stringify(q.counts));
  check('audit counted (3 audited, 1 wrong green)', st.audit.n === 3 && st.audit.wrong_green === 1, JSON.stringify(st.audit));
  check('needs_review cleared', st.needs_review.red === 0 && st.needs_review.yellow === 0, JSON.stringify(st.needs_review));
  const nReviews = Number(sql('select count(*) from reviews'));
  check('one stored review per clip', nReviews === n, String(nReviews));

  // ---- another origin
  const ep = await ctx.newPage();
  await ep.goto(`${EVIL}/evil.html`);
  const out = await ep.evaluate(() => window.done);
  await ep.waitForTimeout(500);
  const frame = ep.frames().find((f) => f !== ep.mainFrame());
  const framed = frame ? await frame.evaluate(() => !!document.getElementById('item')).catch(() => false) : false;
  check('T45 /label cannot be framed by another origin', !framed, frame ? frame.url() : 'no frame');
  check('T43 another origin cannot write a review', Number(sql('select count(*) from reviews')) === nReviews, JSON.stringify(out));
  check('T41 another origin cannot read the queue or play audio', out.read !== 200 && out.audioError === true, JSON.stringify(out));
  const sec = await (await fetch(`${BASE}/label`)).headers;
  check('T45 frame-ancestors none + X-Frame-Options', (sec.get('content-security-policy') || '').includes("frame-ancestors 'none'") && sec.get('x-frame-options') === 'DENY');
  // ---- export the labels into a throwaway corpus (F11's strict readers re-read it before the rename)
  const corpus = fs.mkdtempSync(path.join(os.tmpdir(), 'f17-corpus-'));
  fs.writeFileSync(path.join(corpus, 'labels.csv'), 'clip_id,source,bpm_true,key_true,downbeat_ok,labeled_at\n');
  fs.writeFileSync(path.join(corpus, 'silver.csv'), 'clip_id,source,bpm,key\n');
  fs.writeFileSync(path.join(corpus, 'snapshots.jsonl'), '');
  const exp = execFileSync('uv', ['run', '--frozen', 'crate-golden', 'export', '--db', info.db, '--out', corpus], {
    cwd: path.join(repo, 'service'),
    env: { ...process.env, HOME: tmp, CRATE_CAPTURE_HOME: '' },
  }).toString();
  results.export = exp;
  const labels = fs.readFileSync(path.join(corpus, 'labels.csv'), 'utf8').trim().split('\n').slice(1);
  check('export: one gold row per labelled clip', labels.length === n, `${labels.length} rows`);
  console.log(labels.join('\n'));
  fs.rmSync(corpus, { recursive: true, force: true });
} finally {
  await browser.close();
  evil.close();
  srv.kill();
}
const failed = Object.entries(results.checks).filter(([, v]) => !v.ok);
console.log(results.export || '');
console.log(JSON.stringify({ total_ms: results.total_ms, actions: results.actions, clips: results.clips }));
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
