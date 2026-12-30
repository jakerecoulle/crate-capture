// Bench for #154 (not a test): real relay.mjs + device on FakeLive against the fake relay, ports 47906/47907.
//   node device/test/relay/bench_relay.mjs [--m4a FILE] [--webm FILE]
// Prints the time from "upload complete" to the ack for 1/10/30 MB drops, and the result for real m4a/webm files
// (afconvert runs for real). No sound.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFakeRelay } from "./fake_relay.mjs";
import { encryptDrop } from "./phone_crypto.mjs";
import { startFakeDevice } from "../fake_device.mjs";
import { tone } from "../../src/node/wavio.mjs";

const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const relay = await startFakeRelay({ port: 47906 });
const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), "crate-bench-cloud-"));
const d = await startFakeDevice({ port: 47907, fake: { songTime: 64 },
  relay: { relayUrl: relay.url, cloudDir, relayOpts: { macName: "Bench Mac" } } });
await d.dev.relay.ensureMac();
const mac = relay.mac();
while (!d.dev.relay.status().connected) await new Promise((r) => setTimeout(r, 10));
const k = JSON.parse(fs.readFileSync(path.join(cloudDir, "cloud.json"), "utf8")).k_e2e;

async function run(label, audio, mime) {
  const t0 = performance.now();
  const e = await encryptDrop(k, audio, { title: label, mime });
  const tEnc = performance.now() - t0;
  const t1 = performance.now();
  relay.addDrop(mac, e);
  const ack = await relay.waitAck((m) => m.drop_id === e.drop_id, 120000);
  const ms = performance.now() - t1;
  console.log(`${label.padEnd(28)} ${(audio.length / 1e6).toFixed(1).padStart(6)} MB  ${String(e.chunks.length).padStart(3)} chunks  phone-encrypt ${tEnc.toFixed(0).padStart(5)} ms  drop->ack ${ms.toFixed(0).padStart(5)} ms  ${JSON.stringify(ack.result)}`);
}
for (const s of [5, 60, 170]) await run(`wav ${s}s 44.1k/24 stereo`, tone({ seconds: s, dbfs: -20 }), "audio/wav");
if (opt("--m4a")) await run("m4a (afconvert)", fs.readFileSync(opt("--m4a")), "audio/mp4");
if (opt("--webm")) await run("webm/opus (afconvert)", fs.readFileSync(opt("--webm")), "audio/webm;codecs=opus");
console.log(`rss ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
await d.stop(); await relay.close();
