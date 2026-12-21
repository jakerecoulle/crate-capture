// F14 integration: the real createBrain + FakeLom (real lom.js) + PanelService (real HTTP) + createUi.
// IDs: .team/features/F14/test-plan.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { rig, waitFor, NAMES, REASONS } from "../node/harness.mjs";
import { PanelService } from "./panel_service.mjs";
import { createUi, render } from "../../src/node/ui.mjs";
import { LEVEL_RGB } from "../../src/node/plan.mjs";
import { validate, examples } from "./schema.mjs";

const UI_FAST = { debounceMs: 20, selectionDebounceMs: 30, healthEveryMs: 100000, statusEveryMs: 100000, orphanEveryMs: 100000,
  insertWaitMs: 3000, promptMs: 200 };
const uuid = () => crypto.randomUUID();
const at = (min) => new Date(Date.UTC(2026, 11, 21, 10, min)).toISOString();

function resultFor(level, { audit = false } = {}) {
  const r = structuredClone(examples("valid", "result").find((e) => e.file === "result.t3-yellow-octave.json").json);
  r.level = level; r.audit = audit;
  r.bpm.level = level; r.bpm.reasons = level === "green" ? [] : REASONS[level];
  r.display = { track_name: "Artist – Title", clip_name: NAMES[level], color_rgb: LEVEL_RGB[level] };
  if (level === "green") { r.bpm.value = 120; r.bpm.warp_bpm = 120; r.bpm.candidates = [120]; }
  return r;
}

async function setup({ ui: uiCfg = {}, rigOpts = {} } = {}) {
  const svc = await new PanelService().listen();
  const r = await rig({ svc, ...rigOpts });
  const msgs = [];
  const files = new Map();
  const ui = createUi({ brain: r.brain, client: r.client, out: (...m) => msgs.push(m), config: { ...UI_FAST, ...uiCfg },
    fsx: { stat: async (p) => { if (!files.has(p)) throw new Error("ENOENT"); return files.get(p); } } });
  const last = (w) => [...msgs].reverse().find((m) => m[0] === w);
  const btn = (n) => [...msgs].reverse().find((m) => m[0] === "button" && m[1] === n)?.[2];
  return { ...r, svc, ui, msgs, last, btn, files,
    add(level, o = {}) {
      const capture_id = o.capture_id ?? uuid();
      return svc.addCaptureRecord({ capture_id, level, result: resultFor(level, o), audit: !!o.audit, created_at: o.created_at ?? at(0), ...(o.rec ?? {}) });
    },
    async done() { await ui.stop(); await r.done(); } };
}

// ------------------------------------------------------------------ R1 paths
test("T01/T02/T23 failed review POST keeps the item; retry reuses the review_id; it leaves only after the reload", async () => {
  const t = await setup();
  try {
    const c = t.add("yellow");
    await t.ui.start();
    assert.equal(t.ui.state.review.length, 1);
    t.svc.fault((e) => e.path === "/v1/reviews", { status: 500 });
    const r1 = await t.ui.answer(c.capture_id, { dim: "bpm", action: "half" });
    assert.equal(r1.ok, false);
    assert.equal(t.ui.state.review.length, 1, "item kept");
    assert.ok(t.msgs.some((m) => m[0] === "list" && /not saved, retry/.test(m[2] ?? "")));
    const r2 = await t.ui.answer(c.capture_id, { dim: "bpm", action: "half" });
    assert.equal(r2.ok, true);
    assert.equal(r2.body.review_id, r1.body.review_id, "same press, same id");
    assert.equal(t.svc.reviews.size, 1, "service saw one review");
    assert.deepEqual(validate("review", r2.body), []);
    assert.equal(t.ui.state.review.length, 0, "gone after the service stopped returning it");
  } finally { await t.done(); }
});

test("T02 an item the service still returns after a 201 stays listed", async () => {
  const t = await setup();
  try {
    const c = t.add("red");
    await t.ui.start();
    t.svc.fault((e) => e.path === "/v1/reviews", { status: 201, body: { review_id: "x" } });
    assert.equal((await t.ui.answer(c.capture_id, { dim: "both", action: "confirm" })).ok, true);
    assert.equal(t.ui.state.review.length, 1);
  } finally { await t.done(); }
});

test("T05 skip posts nothing and the item stays", async () => {
  const t = await setup();
  try {
    const c = t.add("yellow");
    await t.ui.start();
    await t.ui.answer(c.capture_id, { action: "skip" });
    assert.equal(t.svc.log.filter((e) => e.path === "/v1/reviews").length, 0);
    assert.equal(t.ui.state.review.length, 1);
  } finally { await t.done(); }
});

test("T06/T07/F17 A4 audit: listed under Audit, source=audit, an audited wrong green raises the banner until acked", async () => {
  const t = await setup();
  try {
    const g = t.add("green", { audit: true });
    t.add("green");
    await t.ui.start();
    assert.deepEqual(t.ui.state.audit.map((c) => c.capture_id), [g.capture_id]);
    assert.equal(t.ui.state.review.length, 0);
    await t.ui.refresh();
    assert.equal(t.ui.state.audit.length, 1, "a refresh does not clear it");
    const r = await t.ui.answer(g.capture_id, { dim: "bpm", action: "double" });
    assert.equal(r.body.source, "audit");
    assert.equal(t.svc.wrongGreen, 1);
    assert.equal(t.ui.state.audit.length, 0);
    assert.match(t.last("banner")[1], /A green was wrong \(1 so far\)/);
    t.ui.ackBanner();
    assert.equal(t.last("banner")[1], "");
  } finally { await t.done(); }
});

test("T13/T74 service down: last list kept, counts '?', buttons off; recovery reloads", async () => {
  const t = await setup();
  try {
    t.add("yellow");
    await t.ui.start();
    t.svc.fault((e) => e.path === "/v1/captures", { status: 503 }, 4);
    await t.ui.refresh();
    assert.equal(t.ui.state.service.ok, false);
    assert.equal(t.ui.state.review.length, 1, "not emptied");
    assert.equal(t.last("counts")[1], "Review ? | Audit ? | Inbox ?");
    for (const b of ["bpm", "key", "confirm", "insert", "insert_all", "dismiss", "retry"]) assert.equal(t.btn(b), 0, b);
    assert.equal((await t.ui.answer(t.ui.state.review[0].capture_id, { dim: "bpm", action: "confirm" })).ok, false);
    await t.ui.refresh();
    assert.equal(t.ui.state.service.ok, true);
    assert.match(t.last("counts")[1], /Review 1 \(0 red, 1 yellow\)/);
  } finally { await t.done(); }
});

test("T14/T15/A5 failed inserts first (even a green), then red, then yellow; counts match /status", async () => {
  const t = await setup();
  try {
    t.add("yellow", { created_at: at(1) }); t.add("yellow", { created_at: at(2) });
    t.add("red", { created_at: at(3) }); t.add("red", { created_at: at(4) }); t.add("red", { created_at: at(5) });
    const f = t.add("green", { rec: { forceState: "insert_failed", needs_review: false, last_error: { code: "PREVIOUS_INSERT_FAILED", message: "red track left" } } });
    await t.ui.start();
    assert.equal(t.ui.state.review[0].capture_id, f.capture_id);
    assert.deepEqual(t.ui.state.review.slice(1).map((c) => c.level), ["red", "red", "red", "yellow", "yellow"]);
    const st = await t.client.status();
    assert.equal(t.ui.state.review.length - 1, st.needs_review.red + st.needs_review.yellow);
    t.ui.select("review", 0);
    assert.match(t.last("detail")[1], /PREVIOUS_INSERT_FAILED/);
    assert.equal(t.btn("retry"), 1);
  } finally { await t.done(); }
});

test("T20/T25/T75 review.changed: one reload per burst; a review from elsewhere drops the item within 2 s", async () => {
  const t = await setup();
  try {
    const c = t.add("yellow");
    await t.ui.start();
    t.brain.start();
    await waitFor(() => t.brain.state().status === "ok", 3000, "brain ok");
    const before = t.svc.log.filter((e) => e.path === "/v1/captures").length;
    for (let i = 0; i < 1000; i++) t.ui.handlers.onReviewChanged({ capture_id: c.capture_id });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(t.svc.log.filter((e) => e.path === "/v1/captures").length - before, 4, "one reload (4 GETs)");
    t.svc.captures.get(c.capture_id).needs_review = false;
    t.svc.append("review.changed", c.capture_id, { capture_id: c.capture_id });
    await waitFor(() => t.ui.state.review.length === 0, 2000, "list dropped the item");
  } finally { await t.done(); }
});

// ------------------------------------------------------------------ Inbox
async function inboxed(t, level, o = {}) {
  const ev = t.addCapture({ level, eventOpts: { stale: true } });
  t.svc.addCaptureRecord({ capture_id: ev.capture_id, level, result: resultFor(level), created_at: o.created_at ?? at(0) });
  return ev;
}

test("T30/T31/T32 Insert: one seq for a double click, inserted into FakeLom, leaves the Inbox after the ack", async () => {
  const t = await setup();
  try {
    t.brain.start();
    const ev = await inboxed(t, "yellow");
    await waitFor(() => t.svc.ackOf(ev.seq)?.status === "inboxed", 3000, "inboxed ack");
    await t.ui.start();
    assert.equal(t.ui.state.inbox.length, 1);
    const [a, b] = await Promise.all([t.ui.insert(ev.capture_id), t.ui.insert(ev.capture_id)]);
    assert.equal([a, b].filter((x) => x.ok).length, 1);
    assert.equal(t.svc.redeliverCalls, 1);
    assert.equal(t.fake.tracks.length, 3, "one new track");
    assert.equal(t.fake.tracks[2].slots[0].clip.name, NAMES.yellow);
    await waitFor(() => t.ui.state.inbox.length === 0, 2000, "inbox reload");
  } finally { await t.done(); }
});

test("T18/T35/T36 Insert all: oldest first, one at a time, each keeps its level colour; summary; target set stated", async () => {
  const t = await setup();
  try {
    t.brain.start();
    const evs = [];
    for (const [i, lv] of ["red", "green", "yellow", "red", "green"].entries()) evs.push(await inboxed(t, lv, { created_at: at(10 - i) }));
    await waitFor(() => evs.every((e) => t.svc.ackOf(e.seq)), 3000, "all inboxed");
    await t.ui.start();
    t.ui.setTab("inbox");
    t.ui.select("inbox", 0);
    assert.match(t.last("detail")[1], /Inserts into the set that holds the lease/);
    const r = await t.ui.insertAll();
    assert.equal(r.done, 5);
    assert.match(t.last("note")[1], /5 of 5 inserted/);
    const names = t.fake.tracks.slice(2).map((tr) => tr.slots[0].clip.name);
    assert.deepEqual(names, ["green", "red", "yellow", "green", "red"].map((l) => NAMES[l]), "oldest first");
    for (const tr of t.fake.tracks.slice(2)) {
      const c = tr.slots[0].clip;
      const lv = Object.keys(NAMES).find((k) => NAMES[k] === c.name);
      assert.equal(c.color_index, { green: 19, yellow: 59, red: 14 }[lv]);
    }
  } finally { await t.done(); }
});

test("T18 Insert all: one failure does not stop the rest and is reported", async () => {
  const t = await setup();
  try {
    t.brain.start();
    const evs = [await inboxed(t, "yellow", { created_at: at(1) }), await inboxed(t, "red", { created_at: at(2) }), await inboxed(t, "yellow", { created_at: at(3) })];
    await waitFor(() => evs.every((e) => t.svc.ackOf(e.seq)), 3000, "all inboxed");
    await t.ui.start();
    t.svc.fault((e) => e.path === `/v1/captures/${evs[1].capture_id}/redeliver`, { status: 409, body: { error: { code: "BAD_STATE", message: "x", retryable: false } } });
    const r = await t.ui.insertAll();
    assert.equal(r.done, 2); assert.equal(r.failed, 1);
    assert.match(t.last("note")[1], /2 of 3 inserted, 1 failed/);
  } finally { await t.done(); }
});

test("T37 Insert all asks first when more than 10", async () => {
  const t = await setup();
  try {
    for (let i = 0; i < 11; i++) t.add("yellow", { rec: { forceState: "inboxed" }, created_at: at(i) });
    await t.ui.start();
    const r = await t.ui.insertAll();
    assert.equal(r.needsConfirm, true); assert.equal(r.count, 11);
    assert.equal(t.svc.redeliverCalls ?? 0, 0);
  } finally { await t.done(); }
});

test("T34 Dismiss: leaves the Inbox; a yellow stays in Needs review and the panel says so; 409 shown", async () => {
  const t = await setup();
  try {
    const c = t.add("yellow", { rec: { forceState: "inboxed" } });
    await t.ui.start();
    assert.equal(t.ui.state.inbox.length, 1); assert.equal(t.ui.state.review.length, 1);
    await t.ui.dismiss(c.capture_id);
    assert.equal(t.ui.state.inbox.length, 0);
    assert.equal(t.ui.state.review.length, 1);
    assert.match(t.ui.state.notes.get(c.capture_id), /stays in Needs review/);
    await t.ui.dismiss(c.capture_id);
    assert.match(t.ui.state.notes.get(c.capture_id), /dismiss failed: BAD_STATE/);
  } finally { await t.done(); }
});

test("T27/A8 observer: reviews work; Insert and Insert all refuse; T71 waiting-for-lease seconds", async () => {
  const t = await setup();
  try {
    const c = t.add("yellow", { rec: { forceState: "inboxed" } });
    t.svc.holder = { instance: "someone-else", seenAt: Date.now() - 15000 };
    await t.ui.start();
    t.ui.handlers.onStatus({ status: "observer" });
    await waitFor(() => t.ui.state.lease.waitS > 0, 1000, "lease wait from /status");
    assert.ok(t.ui.state.lease.waitS >= 44 && t.ui.state.lease.waitS <= 46, String(t.ui.state.lease.waitS));
    assert.match(t.last("status")[1], /waiting for lease \(\d+ s\)/);
    const r = await t.ui.insert(c.capture_id);
    assert.equal(r.ok, false); assert.match(r.error, /another set holds the inserter lease/);
    assert.equal((await t.ui.insertAll()).ok, false);
    assert.equal(t.svc.redeliverCalls ?? 0, 0);
    assert.equal((await t.ui.answer(c.capture_id, { dim: "key", action: "confirm" })).ok, true, "reviews still work");
  } finally { await t.done(); }
});

// ------------------------------------------------------------------ calibrating
test("T40/T12 calibrating badge: flip to false hides it; failed /health -> unknown; missing field -> calibrating", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    assert.equal(t.last("badge")[1], "calibrating");
    t.svc.health = { ok: true, version: "0.1.0", calibrating: false };
    await t.ui.refreshHealth();
    assert.equal(t.last("badge")[1], "");
    t.svc.fault((e) => e.path === "/v1/health", { status: 500 });
    await t.ui.refreshHealth();
    assert.match(t.last("badge")[1], /calibration unknown/);
    t.svc.health = { ok: true, version: "0.1.0" };
    await t.ui.refreshHealth();
    assert.equal(t.last("badge")[1], "calibrating");
  } finally { await t.done(); }
});

// ------------------------------------------------------------------ analyze + Apply
const P = "/Users/me/Samples/loop 120.wav";
function greenResult() {
  const r = resultFor("green");
  r.analyzer_version.service = "0.1.0";
  r.warp = { mode: "markers", markers: [{ beat_time: 0, sample_time: 0.25 }, { beat_time: 33, sample_time: 16.75 }] };
  return r;
}
function withClip(t) {
  t.fake.files[P] = { lengthSec: 16.75 };
  const clip = t.fake.putClip(t.fake.tracks[0], 0, P, { start_marker: 0, end_marker: 16.75, sample_length: 16.75 * 44100 });
  t.fake.selected = clip;
  t.files.set(P, { size: 1000, mtimeMs: 1 });
  return clip;
}
const selOf = (clip) => ({ kind: "audio", clip_id: clip.id, name: clip.name, file_path: clip.file_path, warping: clip.warping,
  start_marker: clip.start_marker, end_marker: clip.end_marker, sample_length: clip.sample_length, sample_rate: 44100,
  warp_markers: [...clip.markers, { beat_time: clip.markers.at(-1).beat_time + 0.03125, sample_time: clip.markers.at(-1).sample_time + 0.01 }] });

test("T50/T56/T58/T62 select -> /analyze -> show -> Apply through the brain lock; a plain Apply posts no label", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    const clip = withClip(t);
    t.svc.analyzeImpl = () => ({ body: greenResult() });
    t.ui.onSelection(JSON.stringify(selOf(clip)));
    await waitFor(() => t.ui.state.analysis.result, 2000, "result");
    const req = t.svc.log.find((e) => e.path === "/v1/analyze").body;
    assert.deepEqual(validate("analyze-request", req), []);
    assert.equal(req.path, P);
    assert.equal(req.region, undefined, "whole clip -> no region");
    assert.match(t.last("analysis")[1], /120 BPM · C maj \(green, calibrating, not verified\)/);
    assert.equal(t.btn("apply"), 1);
    const r = await t.ui.apply();
    assert.equal(r.ok, true, r.message);
    assert.equal(clip.name, NAMES.green);
    assert.equal(clip.color_index, 19);
    assert.deepEqual(clip.markers, greenResult().warp.markers);
    assert.equal(t.fake.tracks.length, 2);
    assert.equal(t.svc.log.filter((e) => e.path === "/v1/reviews").length, 0, "T62");
  } finally { await t.done(); }
});

test("A3 an Apply with a value the user changed posts one source=apply label with the path", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    const clip = withClip(t);
    t.svc.analyzeImpl = () => ({ body: greenResult() });
    t.ui.onSelection(selOf(clip));
    await waitFor(() => t.ui.state.analysis.result, 2000, "result");
    t.ui.setOverride("bpm", "half");
    const r = await t.ui.apply();
    assert.equal(r.ok, true, r.message);
    assert.equal(clip.name, "60 BPM · C maj ?");
    assert.equal(clip.color_index, 59, "a corrected green is yellow");
    const posted = t.svc.log.filter((e) => e.path === "/v1/reviews").map((e) => e.body);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].source, "apply"); assert.equal(posted[0].path, P); assert.equal(posted[0].capture_id, null);
    assert.equal(posted[0].bpm_verdict, "half"); assert.equal(posted[0].true_bpm, 60); assert.equal(posted[0].key_verdict, "skip");
    assert.deepEqual(validate("review", posted[0]), []);
  } finally { await t.done(); }
});

test("T10 select A, then B while A is analyzing: A's late result is dropped; Apply with B's result on A is refused", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    const a = withClip(t);
    t.fake.files["/Users/me/b.wav"] = { lengthSec: 10 };
    const b = t.fake.putClip(t.fake.tracks[1], 0, "/Users/me/b.wav", { start_marker: 0, end_marker: 10, sample_length: 441000 });
    t.files.set("/Users/me/b.wav", { size: 5, mtimeMs: 1 });
    let n = 0;
    t.svc.analyzeImpl = () => ({ body: greenResult(), delayMs: n++ === 0 ? 300 : 0 });
    t.ui.onSelection(selOf(a));
    await waitFor(() => t.ui.state.analysis.inFlight, 1000, "A in flight");
    t.ui.onSelection(selOf(b));
    await waitFor(() => t.svc.log.filter((e) => e.path === "/v1/analyze").length === 2, 2000, "B requested");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(t.ui.state.analysis.analyzed.clip_id, b.id, "B's result kept, A's discarded");
    t.ui.onSelection(selOf(a));   // back to A: B's result must not be applied to A
    t.fake.selected = a;
    assert.equal(t.ui.state.analysis.applyEnabled, false);
    const r = await t.ui.apply();
    assert.equal(r.ok, false); assert.equal(r.error, "SELECTION_CHANGED");
    assert.equal(t.fake.calls.length, 0);
  } finally { await t.done(); }
});

test("T51 ten selections in a burst -> one /analyze request (last wins)", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    const clip = withClip(t);
    t.svc.analyzeImpl = () => ({ body: greenResult() });
    for (let i = 0; i < 10; i++) t.ui.onSelection({ ...selOf(clip), start_marker: i, end_marker: 16 });
    await waitFor(() => t.ui.state.analysis.result, 2000, "result");
    const reqs = t.svc.log.filter((e) => e.path === "/v1/analyze");
    assert.equal(reqs.length, 1);
    assert.deepEqual(reqs[0].body.region, { start_s: 9, end_s: 16 });
  } finally { await t.done(); }
});

test("T54/T55 service errors get distinct messages and never show a level; retry works after a 504", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    const clip = withClip(t);
    t.ui.state.analysis.selection = selOf(clip);
    const seen = new Set();
    for (const [status, code] of [[400, "BAD_REQUEST"], [404, "FILE_NOT_FOUND"], [415, "UNSUPPORTED_AUDIO"], [504, "ANALYSIS_TIMEOUT"]]) {
      t.svc.analyzeImpl = () => ({ status, body: { error: { code, message: code === "UNSUPPORTED_AUDIO" ? "cannot analyze mp3 yet: only WAV, AIFF and FLAC" : "x", retryable: status === 504 } } });
      const r = await t.ui.analyzeSelection();
      assert.equal(r.ok, false);
      const text = t.last("analysis")[1];
      assert.ok(!/\b(green|yellow|red)\b/.test(text), text);
      seen.add(text);
      assert.equal(t.ui.state.analysis.inFlight, null, "spinner cleared");
      assert.equal(t.ui.state.analysis.result, null, "no stale result");
    }
    assert.equal(seen.size, 4);
    assert.ok([...seen].some((s) => /cannot analyze mp3 yet/.test(s)));
    assert.ok([...seen].some((s) => /timed out/.test(s)));
    t.svc.analyzeImpl = () => ({ body: greenResult() });
    assert.equal((await t.ui.analyzeSelection()).ok, true);
  } finally { await t.done(); }
});

test("T53 unsaved clip: red UNSAVED_CLIP, no request; T52 MIDI: cannot analyze", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    t.ui.onSelection({ kind: "audio", clip_id: 9, name: "x", file_path: null });
    assert.match(t.last("analysis")[1], /red UNSAVED_CLIP/);
    t.ui.onSelection({ kind: "midi", clip_id: 10, name: "m" });
    assert.match(t.last("analysis")[1], /MIDI/);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(t.svc.log.filter((e) => e.path === "/v1/analyze").length, 0);
  } finally { await t.done(); }
});

test("T57 drop: analyzed, never inserted, Apply off (no clip)", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    t.svc.analyzeImpl = () => ({ body: greenResult() });
    const r = await t.ui.drop(["/Users/me/a.wav", "/Users/me/b.wav"]);
    assert.equal(r.ok, true);
    assert.match(t.last("analysis")[1], /first audio file of 2/);
    assert.equal(t.ui.state.analysis.applyEnabled, false);
    assert.equal((await t.ui.apply()).ok, false);
    assert.equal(t.fake.tracks.length, 2); assert.equal(t.fake.calls.length, 0);
  } finally { await t.done(); }
});

test("T11 the file changed after analysis: Apply refuses and re-analyzes", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    const clip = withClip(t);
    t.svc.analyzeImpl = () => ({ body: greenResult() });
    t.ui.onSelection(selOf(clip));
    await waitFor(() => t.ui.state.analysis.result, 2000, "result");
    t.files.set(P, { size: 1000, mtimeMs: 2 });
    const r = await t.ui.apply();
    assert.equal(r.error, "FILE_CHANGED");
    assert.equal(t.fake.calls.length, 0);
    await waitFor(() => t.svc.log.filter((e) => e.path === "/v1/analyze").length === 2, 2000, "re-analysis");
  } finally { await t.done(); }
});

test("T17 > 2 markers: prompt; no answer = no ops; yes replaces", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    const clip = withClip(t);
    clip.warping = 1;
    clip.markers = [{ beat_time: 0, sample_time: 0 }, { beat_time: 4, sample_time: 2.2 }, { beat_time: 8, sample_time: 4.1 }, { beat_time: 33, sample_time: 16.75 }];
    t.svc.analyzeImpl = () => ({ body: greenResult() });
    t.ui.onSelection(selOf(clip));
    await waitFor(() => t.ui.state.analysis.result, 2000, "result");
    const r = await t.ui.apply();
    assert.equal(r.needsConfirm, true);
    assert.match(t.last("prompt")[1], /Replace your warp markers\? This clip has 4/);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(t.last("prompt")[1], "", "expired = No");
    assert.equal(t.fake.calls.length, 0);
    await t.ui.apply();
    const y = await t.ui.promptAnswer(true);
    assert.equal(y.ok, true, y.message);
    assert.deepEqual(clip.markers, greenResult().warp.markers);
  } finally { await t.done(); }
});

test("T64/T65 hung executor: 'Apply timed out, clip state unknown', then EXECUTOR_BUSY, no retry loop", async () => {
  const t = await setup({ rigOpts: { hang: true, config: { opTimeoutMs: 150 } } });
  try {
    await t.ui.start();
    const clip = withClip(t);
    t.svc.analyzeImpl = () => ({ body: greenResult() });
    t.ui.onSelection(selOf(clip));
    await waitFor(() => t.ui.state.analysis.result, 2000, "result");
    const r = await t.ui.apply();
    assert.equal(r.error, "EXECUTOR_TIMEOUT");
    assert.match(t.last("analysis")[1], /Apply timed out, clip state unknown/);
    const again = await t.ui.apply();
    assert.equal(again.error, "EXECUTOR_BUSY");
    assert.equal(t.lom.sent.length, 1, "no retry loop");
  } finally { await t.done(); }
});

// ------------------------------------------------------------------ orphan (A4) and UI faults
test("T72 executor timeout after create_audio_track: the empty track is flagged red '? capture failed'", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    t.fake.newTrack("Artist – Title");
    t.ui.handlers.onInsertFailed({ seq: 7, capture_id: uuid(), code: "EXECUTOR_TIMEOUT", track_name: "Artist – Title" });
    const done = await t.ui.sweepOrphans();
    assert.equal(done.length, 1); assert.equal(done[0].flagged, 1);
    assert.equal(t.fake.tracks.at(-1).name, "? capture failed");
    assert.equal(t.fake.tracks.length, 3, "nothing deleted");
    assert.match(t.last("banner")[1], /Remove it yourself/);
    t.ui.handlers.onInsertFailed({ seq: 8, capture_id: uuid(), code: "EXECUTOR_TIMEOUT", track_name: "X" });
    t.ui.handlers.onLateResult({ id: "ev8.abc.1", status: "inserted" });
    assert.equal(t.ui.orphans.size, 0, "lom.js finished it itself");
  } finally { await t.done(); }
});

test("T19 a throwing panel outlet cannot stop inserts", async () => {
  const svc = await new PanelService().listen();
  const r = await rig({ svc });
  const ui = createUi({ brain: r.brain, client: r.client, out: () => { throw new Error("boom"); }, config: UI_FAST });
  try {
    await ui.start();
    r.brain.start();
    const ev = r.addCapture({ level: "yellow" });
    await waitFor(() => svc.ackOf(ev.seq)?.status === "inserted", 3000, "insert despite UI errors");
    assert.equal(ui.state.uiError, true);
  } finally { await ui.stop(); await r.done(); }
});

test("legend toggle (the (i) button) paints and hides the shared legend", async () => {
  const t = await setup();
  try {
    await t.ui.start();
    assert.equal(t.ui.toggleLegend(), true);
    assert.match(t.last("legend")[1], /What the colors mean/);
    t.ui.toggleLegend();
    assert.equal(t.last("legend")[1], "");
  } finally { await t.done(); }
});

test("render never throws on odd state (UI error isolation)", () => {
  assert.doesNotThrow(() => render({ now: 0, service: {}, analysis: {}, review: [{}], selected: { review: undefined } }));
});

// ------------------------------------------------------------------ review fixes S1 / S4 / N1
const labels = (t) => t.svc.log.filter((e) => e.path === "/v1/reviews").map((e) => e.body);
async function analyzed(t, result) {
  await t.ui.start();
  const clip = withClip(t);
  t.svc.analyzeImpl = () => ({ body: result });
  t.ui.onSelection(selOf(clip));
  await waitFor(() => t.ui.state.analysis.result, 2000, "result");
  return clip;
}

test("S1 a repeated Apply with the same override posts one label; a new value posts once more", async () => {
  const t = await setup();
  try {
    await analyzed(t, greenResult());
    t.ui.setOverride("bpm", "half");
    assert.equal((await t.ui.apply()).ok, true);
    const again = await t.ui.apply();
    assert.equal(again.ok, true);
    assert.equal(again.label.skipped, true);
    assert.equal(labels(t).length, 1, "same clip, dimension and value: one label");
    t.ui.setOverride("key", "D major");
    const third = await t.ui.apply();
    assert.equal(third.ok, true, JSON.stringify(third.label ?? third.message));
    const ls = labels(t);
    assert.equal(ls.length, 2);
    assert.equal(ls[1].bpm_verdict, "skip", "the bpm label is not sent again");
    assert.equal(ls[1].key_verdict, "wrong"); assert.equal(ls[1].true_key, "D major");
    assert.notEqual(ls[0].review_id, ls[1].review_id);
  } finally { await t.done(); }
});

test("S1 a failed label post is retried with the same review_id, then never again", async () => {
  const t = await setup();
  try {
    await analyzed(t, greenResult());
    t.ui.setOverride("bpm", "double");
    t.svc.fault((e) => e.path === "/v1/reviews", { status: 500 });
    const r1 = await t.ui.apply();
    assert.equal(r1.label.ok, false);
    const r2 = await t.ui.apply();
    assert.equal(r2.label.ok, true);
    const ls = labels(t);
    assert.equal(ls.at(-1).review_id, ls[0].review_id, "a retry reuses the id");
    await t.ui.apply();
    assert.equal(labels(t).length, ls.length, "saved: no further post");
  } finally { await t.done(); }
});

test("S4 the label's true_bpm uses the same base as the clip name (warp_bpm, not value)", async () => {
  const t = await setup();
  try {
    const r = greenResult();
    r.bpm.value = 119.8; r.bpm.warp_bpm = 120;   // meta-locked: the name and the warp say 120
    const clip = await analyzed(t, r);
    t.ui.setOverride("bpm", "half");
    const out = await t.ui.apply();
    assert.equal(out.ok, true, out.message);
    assert.match(clip.name, /^60 BPM/);
    assert.equal(labels(t)[0].true_bpm, 60);
  } finally { await t.done(); }
});

test("N1 picking the key the service already gave is not an override: green stays green, no label", async () => {
  const t = await setup();
  try {
    const clip = await analyzed(t, greenResult());
    t.ui.setOverride("key", greenResult().key.value);
    const out = await t.ui.apply();
    assert.equal(out.ok, true, out.message);
    assert.equal(clip.name, NAMES.green);
    assert.equal(clip.color_index, 19);
    assert.equal(labels(t).length, 0);
  } finally { await t.done(); }
});
