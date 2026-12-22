// F14 bench: node device/test/ui/bench_ui.mjs  (prints a JSON summary; numbers go into .team/features/F14/bench.md)
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import crypto from "node:crypto";
import { rig, waitFor, NAMES } from "../node/harness.mjs";
import { PanelService } from "./panel_service.mjs";
import { createUi, render, planApply, calibratingState } from "../../src/node/ui.mjs";
import { FakeLive, loadLom } from "../lom/fake_lom.mjs";
import { LEVEL_RGB } from "../../src/node/plan.mjs";
import { examples } from "./schema.mjs";

const out = {};
const base = examples("valid", "result").find((e) => e.file === "result.t3-yellow-octave.json").json;
const at = (i) => new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString();

// 1. render cost for 500-item lists
{
  const items = Array.from({ length: 500 }, (_, i) => ({ capture_id: `c${i}`, level: i % 3 ? "yellow" : "red", state: "inboxed", created_at: at(i), result: base }));
  const s = { now: Date.now(), tab: "review", service: { ok: true, listsAt: Date.now() }, cal: calibratingState({ calibrating: true }, false),
    review: items, audit: [], inbox: items, selected: { review: "c3" }, shown: {}, posting: new Map(), inserting: new Map(), notes: new Map(),
    wrongGreen: { count: 0, acked: 0 }, analysis: {} };
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) render(s);
  out.render_500_items_ms = +((performance.now() - t0) / 100).toFixed(3);
}

// 2. 200-item lists refreshed while the brain inserts; event-loop delay
{
  const svc = await new PanelService().listen();
  const r = await rig({ svc });
  for (let i = 0; i < 200; i++) svc.addCaptureRecord({ capture_id: crypto.randomUUID(), level: "yellow", result: base, created_at: at(i) });
  const ui = createUi({ brain: r.brain, client: r.client, config: { debounceMs: 5, healthEveryMs: 1e6, statusEveryMs: 1e6, orphanEveryMs: 1e6 } });
  await ui.start(); r.brain.start();
  const h = monitorEventLoopDelay({ resolution: 1 }); h.enable();
  const evs = Array.from({ length: 20 }, () => r.addCapture({ level: "yellow" }));
  for (let i = 0; i < 50; i++) { ui.handlers.onReviewChanged({}); await new Promise((x) => setTimeout(x, 10)); }
  await waitFor(() => evs.every((e) => svc.ackOf(e.seq)?.status === "inserted"), 10000, "inserts");
  h.disable();
  out.refresh_200_items_max_loop_delay_ms = +(h.max / 1e6).toFixed(1);
  out.refresh_200_items_p99_loop_delay_ms = +(h.percentile(99) / 1e6).toFixed(1);
  out.inserts_during_refresh = evs.length;
  await ui.stop(); await r.done();
}

// 3. Insert all: 20 inboxed captures into FakeLom
{
  const svc = await new PanelService().listen();
  const r = await rig({ svc });
  r.brain.start();
  const evs = [];
  for (let i = 0; i < 20; i++) {
    const lv = ["green", "yellow", "red"][i % 3];
    const ev = r.addCapture({ level: lv, eventOpts: { stale: true } });
    const res = structuredClone(base); res.level = lv; res.display = { track_name: "A – T", clip_name: NAMES[lv], color_rgb: LEVEL_RGB[lv] };
    svc.addCaptureRecord({ capture_id: ev.capture_id, level: lv, result: res, created_at: at(i) });
    evs.push(ev);
  }
  await waitFor(() => evs.every((e) => svc.ackOf(e.seq)), 5000, "inboxed");
  const ui = createUi({ brain: r.brain, client: r.client, config: { debounceMs: 5, healthEveryMs: 1e6, statusEveryMs: 1e6, orphanEveryMs: 1e6 } });
  await ui.start();
  const t0 = performance.now();
  const res = await ui.insertAll({ confirmed: true });
  out.insert_all_20_ms = Math.round(performance.now() - t0);
  out.insert_all_20_summary = ui.state.insertAll.summary;
  out.insert_all_tracks_created = r.fake.tracks.length - 2;
  await ui.stop(); await r.done();
}

// 4. 300-marker DRIFT_SEVERE Apply in FakeLom (real lom.js)
{
  const P = "/x/long.wav";
  const fake = new FakeLive({ files: { [P]: { lengthSec: 150.1 } } });
  const clip = fake.putClip(fake.tracks[0], 0, P);
  fake.selected = clip;
  const lom = loadLom(fake);
  const r = structuredClone(base);
  r.warp = { mode: "markers", markers: Array.from({ length: 300 }, (_, i) => ({ beat_time: i, sample_time: 0.1 + i * 0.5 })) };
  const plan = planApply({ result: r, analyzed: { clip_id: clip.id, file_path: P, name: clip.name, warp_markers: FakeLive.reported(clip) }, id: "b1" });
  const t0 = performance.now();
  lom.send("exec", JSON.stringify(plan.request));
  out.apply_300_markers_ms = Math.round(performance.now() - t0);
  out.apply_300_markers_status = lom.results[0].status;
  out.apply_300_markers_in_clip = clip.markers.length;
}

// 5. heap after 1000 review.changed and 200 selections
{
  const svc = await new PanelService().listen();
  const r = await rig({ svc });
  const ui = createUi({ brain: r.brain, client: r.client, config: { debounceMs: 1, selectionDebounceMs: 1, healthEveryMs: 1e6, statusEveryMs: 1e6, orphanEveryMs: 1e6 } });
  await ui.start();
  global.gc?.();
  const h0 = process.memoryUsage().heapUsed;
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 100; i++) ui.handlers.onReviewChanged({});
    for (let i = 0; i < 20; i++) ui.onSelection({ kind: "midi", clip_id: i });
    await new Promise((x) => setTimeout(x, 20));
  }
  global.gc?.();
  out.heap_growth_kb = Math.round((process.memoryUsage().heapUsed - h0) / 1024);
  out.gets_for_1000_review_changed = svc.log.filter((e) => e.path === "/v1/captures").length / 4 - 1;
  await ui.stop(); await r.done();
}
console.log(JSON.stringify(out, null, 2));
