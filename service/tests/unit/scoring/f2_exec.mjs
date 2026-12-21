// Run F5 warp plans through F2's real executor (device/src/live/lom.js in FakeLive).
// Usage: node f2_exec.mjs <cases.json>   cases: [{markers:[{beat_time,sample_time}], L, level, name}]
// Prints one JSON line: {total, ok, bad, first_failure}.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeLom = path.resolve(here, "../../../../device/test/lom/fake_lom.mjs");
const { FakeLive, loadLom } = await import(pathToFileURL(fakeLom).href);

const cases = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let ok = 0, bad = 0, first = null;
cases.forEach((c, i) => {
  const p = `/lib/c${i}/clip.wav`;
  const fake = new FakeLive({ files: { [p]: { lengthSec: c.L } } });
  const lom = loadLom(fake);
  const rgb = { green: 0x3dc300, yellow: 0xffe600, red: 0xff3636 }[c.level];
  const ops = [["find_clip_by_path", p], ["create_audio_track"], ["set_track_name", "$track", "T"],
    ["create_audio_clip", "$track", 0, p], ["set_warping", "$clip", 1], ["remove_existing_warp_markers", "$clip"]];
  for (const m of c.markers) ops.push(["add_warp_marker", "$clip", m.beat_time, m.sample_time]);
  ops.push(["set_clip_color", "$clip", rgb], ["set_clip_name", "$clip", c.name], ["readback", { level: c.level }]);
  lom.send("exec", JSON.stringify({ id: "x", mode: "insert", ops }));
  const r = lom.results[0];
  const good = r && !r.error && r.ok !== false && (r.failed === undefined || r.failed.length === 0);
  if (good) ok++; else { bad++; if (!first) first = { case: c, result: r }; }
});
console.log(JSON.stringify({ total: cases.length, ok, bad, first_failure: first }));
