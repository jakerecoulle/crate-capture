// Fake device for the extension's tests (pragmatist §7 day 0): the REAL server.mjs, ingest.mjs and lom.js,
// with lom.js running on FakeLive instead of Ableton. Ports 47893-47911 per the test plan.
//
//   node device/test/fake_device.mjs [--port 47893] [--root /tmp/x] [--playing] [--song-beats 64]
//        [--warp-stuck] [--clip-fail "msg"] [--recording] [--hang] [--helper-token-dir /tmp/y]
// --helper-token-dir: write/read <dir>/helper-token like the real device, so Mac Capture's tests can send.
//
// In code: const d = await startFakeDevice({port, root, fake:{...FakeLive options}, hang:false}); ... d.stop()
// d.fake is the FakeLive (inspect tracks/clips, flip playing/recordMode while running).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLive, loadLom } from "./lom/fake_lom.mjs";
import { createDevice } from "../src/node/device.mjs";
import { parseWav } from "../src/node/wavio.mjs";
import { ensureHelperToken } from "../src/node/helper_token.mjs";

export async function startFakeDevice({ port = 47893, root, fake: fakeOpts = {}, hang = false, log = () => {}, ingestOpts = {}, relay = {}, helperToken = null } = {}) {
  root ??= fs.mkdtempSync(path.join(os.tmpdir(), "crate-fake-device-"));
  const fake = new FakeLive({
    existingTracks: 2,
    resolveFile: (p) => { try { const i = parseWav(fs.readFileSync(p)); return { lengthSec: i.frames / i.sampleRate, sampleRate: i.sampleRate }; } catch { return null; } },
    ...fakeOpts,
  });
  let dev = null;
  const h = loadLom(fake);
  h.ctx.outlet = (_n, addr, v) => { if (addr === "/lom/result") setImmediate(() => dev.onLomResult(v)); };
  // Real-time pump for FakeLive's virtual clock: run due timers every 10 ms.
  const t0 = Date.now();
  const pump = setInterval(() => {
    fake.time = Math.max(fake.time, Date.now() - t0);
    fake.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
    while (fake.timers.length && fake.timers[0].at <= fake.time) fake.timers.shift().fn();
  }, 10);
  dev = createDevice({
    root, port, log, allowedOrigins: [], statusPollMs: 0, ingestOpts: { gapMs: 20, recordPollMs: 100, ...ingestOpts },
    lomSend: (json) => { if (!hang) setImmediate(() => { h.ctx.messagename = "exec"; h.ctx.exec(json); }); },
    lomAbort: (id) => { h.ctx.abort(id); },
    helperToken,
    ...relay,   // {relayUrl, cloudDir, relayOpts, onRelay, onPhonePaired} for the phone relay tests
  });
  let bound;
  try { bound = await dev.start(); } catch (e) { clearInterval(pump); throw e; }   // no stray timer keeps the process alive
  // status for GET /v2/status comes from a poll; keep it fresh in the fake
  await dev.poll();
  const poller = setInterval(() => dev.poll(), 200);
  return {
    port: bound, root, fake, dev,
    setHang(v) { hang = v; },
    async stop() { clearInterval(poller); clearInterval(pump); await dev.stop(); },
  };
}

const isMain = (() => { try { return path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const fakeOpts = {
    playing: a.includes("--playing"), songTime: Number(opt("--song-beats") ?? 0), warpingNever: a.includes("--warp-stuck"),
    clipCreateError: opt("--clip-fail") ?? null, recordMode: a.includes("--recording") ? 1 : 0,
  };
  if (fakeOpts.recordMode) fakeOpts.playing = true;
  const d = await startFakeDevice({ port: Number(opt("--port") ?? 47893), root: opt("--root"), fake: fakeOpts, hang: a.includes("--hang"),
    helperToken: opt("--helper-token-dir") ? ensureHelperToken(opt("--helper-token-dir")) : null,
    log: (lvl, m) => console.error(`[${lvl}] ${m}`) });
  console.log(`fake device on http://127.0.0.1:${d.port}  root ${d.root}`);
}
