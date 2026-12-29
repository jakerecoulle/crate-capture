// Bench: POST real-size drops through the fake device (real server + ingest + lom.js on FakeLive).
//   node device/test/bench_drop.mjs
import { startFakeDevice } from "./fake_device.mjs";
import { tone } from "../src/node/wavio.mjs";
import { trimSilence } from "../src/node/trim.mjs";

const EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const d = await startFakeDevice({ port: 47911 });
const rows = [];
for (const [label, s, pad] of [["10 s 48k/24 stereo", 10, 1], ["60 s", 60, 1], ["300 s (max)", 298, 1]]) {
  const wav = tone({ seconds: s, sampleRate: 48000, dbfs: -20, padSilenceS: pad });
  const t0 = performance.now(); trimSilence(wav); const trimMs = performance.now() - t0;
  const id = `0190a1b2-c3d4-7e5f-8a9b-${String(rows.length + 1).padStart(12, "0")}`;
  const t1 = performance.now();
  const r = await fetch(`http://127.0.0.1:${d.port}/v2/drops`, { method: "POST", body: wav,
    headers: { Origin: EXT, "X-Drop-Id": id, "X-Drop-Name": encodeURIComponent(label), "Content-Type": "audio/wav" } });
  const body = await r.json();
  rows.push({ label, mb: (wav.length / 1e6).toFixed(1), trim_ms: trimMs.toFixed(0), post_ms: (performance.now() - t1).toFixed(0), state: body.state, dur_s: body.dur_s, head_ms: body.trimmed_ms?.head });
}
console.table(rows);
await d.stop();
