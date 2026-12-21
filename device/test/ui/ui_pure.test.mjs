// node --test device/test/ui/ — pure parts of the F14 panel (ui.mjs). IDs: .team/features/F14/test-plan.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  reviewBody, parseBpmInput, parseKeyInput, relativeKey, shortKey, fmtBpm, KEY_NAMES, sortReview, sortInbox, reasonLines,
  calibratingState, levelWords, analyzable, regionFromClip, beatToSeconds, normalizeDrop, checkResultForApply, planApply,
  failedExistingName, render, itemRow, mergeById,
} from "../../src/node/ui.mjs";
import { LEVEL_RGB, sanitizeName } from "../../src/node/plan.mjs";
import { validate, examples } from "./schema.mjs";

const CID = "0193f2a4-6b1c-7d3e-9f00-4a5b6c7d8e9f";
const rid = () => crypto.randomUUID();
const RESULT = examples("valid", "result").find((e) => e.file === "result.t3-yellow-octave.json").json;   // 174 BPM? (87), C major green
const body = (press, o = {}) => reviewBody(press, { capture_id: CID, source: "needs_review", review_id: rid(), result: RESULT, ...o });

// ------------------------------------------------------------------ T03 / T04 / T23 / T100
test("T03 button -> verdict table; every body validates against review.v1", () => {
  const cases = [
    [{ dim: "both", action: "confirm" }, { bpm_verdict: "correct", key_verdict: "correct" }],
    [{ dim: "bpm", action: "confirm" }, { bpm_verdict: "correct", key_verdict: "skip" }],
    [{ dim: "bpm", action: "double" }, { bpm_verdict: "double", true_bpm: 348, key_verdict: "skip" }],
    [{ dim: "bpm", action: "half" }, { bpm_verdict: "half", true_bpm: 87, key_verdict: "skip" }],
    [{ dim: "bpm", action: "pick", value: 87 }, { bpm_verdict: "wrong", true_bpm: 87, key_verdict: "skip" }],
    [{ dim: "bpm", action: "type", value: "91.5" }, { bpm_verdict: "wrong", true_bpm: 91.5, key_verdict: "skip" }],
    [{ dim: "key", action: "confirm" }, { bpm_verdict: "skip", key_verdict: "correct" }],
    [{ dim: "key", action: "relative" }, { bpm_verdict: "skip", key_verdict: "relative", true_key: "A minor" }],
    [{ dim: "key", action: "pick", value: "A minor" }, { bpm_verdict: "skip", key_verdict: "wrong", true_key: "A minor" }],
  ];
  for (const [press, want] of cases) {
    const r = body(press);
    assert.ok(r.ok, JSON.stringify(press) + " " + r.error);
    for (const [k, v] of Object.entries(want)) assert.equal(r.body[k], v, `${JSON.stringify(press)} ${k}`);
    assert.deepEqual(validate("review", r.body), [], JSON.stringify(r.body));
    assert.equal(r.body.source, "needs_review");
    assert.equal(r.body.path, null);
    assert.equal(r.body.capture_id, CID);
  }
});

test("T05 skip is never posted, and Confirm is never a skip", () => {
  const r = body({ action: "skip" });
  assert.equal(r.ok, false); assert.equal(r.skip, true);
  const c = body({ dim: "both", action: "confirm" }).body;
  assert.notEqual(c.bpm_verdict, "skip"); assert.notEqual(c.key_verdict, "skip");
});

test("T04 property: no body carries a non-skip verdict for a dimension the user did not act on", () => {
  const presses = [["bpm", "confirm"], ["bpm", "double"], ["bpm", "half"], ["bpm", "type", "100"], ["bpm", "pick", "87"],
    ["key", "confirm"], ["key", "relative"], ["key", "pick", "D minor"]];
  for (const [dim, action, value] of presses) {
    const b = body({ dim, action, value }).body;
    if (dim === "bpm") { assert.equal(b.key_verdict, "skip"); assert.equal(b.true_key, undefined); }
    if (dim === "key") { assert.equal(b.bpm_verdict, "skip"); assert.equal(b.true_bpm, undefined); }
  }
});

test("T06/A2 audit Confirm posts correct/correct with source=audit", () => {
  const green = examples("valid", "result").find((e) => e.file === "result.green-all.json").json;
  const r = reviewBody({ dim: "both", action: "confirm" }, { capture_id: CID, source: "audit", review_id: rid(), result: green });
  assert.equal(r.body.source, "audit");
  assert.equal(r.body.bpm_verdict, "correct"); assert.equal(r.body.key_verdict, "correct");
  assert.deepEqual(validate("review", r.body), []);
});

test("T22 typed value and key picker reject bad input; nothing is posted", () => {
  for (const bad of ["", "abc", "NaN", "0", "-90", "19.9", "400.1", "1e3", "Infinity", " ", "12a", null, undefined]) {
    assert.equal(parseBpmInput(bad).ok, false, String(bad));
    assert.equal(body({ dim: "bpm", action: "type", value: bad }).ok, false, String(bad));
  }
  for (const ok of ["20", "400", "87.25", 120]) assert.equal(parseBpmInput(ok).ok, true, String(ok));
  assert.equal(KEY_NAMES.length, 24);
  for (const bad of ["C# major", "c major", "D min", "H minor", ""]) {
    assert.equal(parseKeyInput(bad).ok, false, bad);
    assert.equal(body({ dim: "key", action: "pick", value: bad }).ok, false);
  }
});

test("T23 every press gets a fresh uuid review_id unless the caller passes one", () => {
  const a = body({ dim: "bpm", action: "confirm" }).body.review_id, b = body({ dim: "bpm", action: "confirm" }).body.review_id;
  assert.notEqual(a, b);
  const fixed = rid();
  assert.equal(body({ dim: "bpm", action: "confirm" }, { review_id: fixed }).body.review_id, fixed);
});

test("key helpers: relative, short form, BPM format mirrors the service", () => {
  assert.equal(relativeKey("D minor"), "F major");
  assert.equal(relativeKey("F major"), "D minor");
  assert.equal(relativeKey("Bb minor"), "Db major");
  assert.equal(relativeKey("Eb major"), "C minor");
  for (const k of KEY_NAMES) assert.equal(relativeKey(relativeKey(k)), k);
  assert.equal(shortKey("D minor"), "D min");
  assert.equal(fmtBpm(85.04), "85"); assert.equal(fmtBpm(85.06), "85.1"); assert.equal(fmtBpm(171.4), "171.4"); assert.equal(fmtBpm(null), "??");
});

// ------------------------------------------------------------------ ordering (A5) and rows
test("A5 order: failed inserts, then red, then yellow; newest first within each", () => {
  const mk = (id, level, created_at, state = "inserted") => ({ capture_id: id, level, created_at, state });
  const items = [mk("y-old", "yellow", "2026-12-20T10:00:00Z"), mk("r-old", "red", "2026-12-20T09:00:00Z"),
    mk("f", "red", "2026-12-19T09:00:00Z", "insert_failed"), mk("y-new", "yellow", "2026-12-21T10:00:00Z"),
    mk("r-new", "red", "2026-12-21T09:00:00Z")];
  assert.deepEqual(sortReview(items).map((c) => c.capture_id), ["f", "r-new", "r-old", "y-new", "y-old"]);
  assert.deepEqual(sortInbox(items).map((c) => c.capture_id), ["f", "r-old", "y-old", "r-new", "y-new"]);
  assert.deepEqual(mergeById([items[0]], [items[0], items[1]]).map((c) => c.capture_id), ["y-old", "r-old"]);
});

test("T21 reasons: every non-green dimension, unknown codes shown raw; option A name shown", () => {
  const r = structuredClone(RESULT);
  r.bpm.reasons = ["OCTAVE_AMBIGUOUS", "SOME_NEW_CODE"];
  r.display.clip_name = "85.7 BPM? (171.4) · C maj";
  const lines = reasonLines(r);
  assert.ok(lines.some((l) => l.startsWith("bpm yellow") && l.includes("OCTAVE_AMBIGUOUS") && l.includes("SOME_NEW_CODE")));
  assert.ok(!lines.some((l) => l.startsWith("key")), "green key with no reasons is not listed");
  const row = itemRow({ capture_id: CID, level: "yellow", created_at: "2026-12-21T10:00:00Z", result: r }, Date.parse("2026-12-21T10:01:00Z"));
  assert.match(row, /YELLOW .*85\.7 BPM\? \(171\.4\)/);
});

test("T76 long titles and control characters: stripped, capped, unicode kept", () => {
  const r = structuredClone(RESULT);
  r.display.track_name = "Ünïcødé \u0007bell\u001b " + "x".repeat(500);
  const row = itemRow({ capture_id: CID, level: "yellow", created_at: "2026-12-21T10:00:00Z", result: r }, Date.now());
  assert.ok(!/[\u0000-\u001f]/.test(row));
  assert.match(row, /Ünïcødé bell/);
  assert.ok(row.length < 200);
});

// ------------------------------------------------------------------ T12 / T41 calibrating
test("T12 calibrating: missing or lying field = calibrating; a failed /health never flips it to calibrated", () => {
  assert.equal(calibratingState({ calibrating: false }, false).calibrating, false);
  assert.equal(calibratingState({ calibrating: true }, false).calibrating, true);
  assert.equal(calibratingState({}, false).calibrating, true);
  assert.equal(calibratingState({ calibrating: "no" }, false).calibrating, true);
  assert.equal(calibratingState({ calibrating: 0 }, false).calibrating, true);
  const was = calibratingState({ calibrating: false }, false);
  const now = calibratingState(null, true, was);
  assert.equal(now.calibrating, "unknown");
  assert.notEqual(now.text, "");
  assert.equal(calibratingState(null, true, calibratingState({ calibrating: true }, false)).calibrating, true);
  assert.equal(levelWords("green", calibratingState({}, false)), "green, calibrating, not verified");
  assert.equal(levelWords("green", now), "green (calibration unknown)");
  assert.equal(levelWords("green", was), "green");
  assert.equal(levelWords("yellow", was), "yellow");
});

function baseState(over = {}) {
  return { now: Date.parse("2026-12-21T12:00:00Z"), tab: "review", service: { ok: true, listsAt: Date.parse("2026-12-21T12:00:00Z") },
    cal: calibratingState({ calibrating: true }, false), brainStatus: "ok", lease: { observer: false, waitS: 0 },
    review: [], audit: [], inbox: [], selected: {}, shown: {}, posting: new Map(), inserting: new Map(), notes: new Map(),
    wrongGreen: { count: 0, acked: 0 }, analysis: {}, ...over };
}
const green = examples("valid", "result").find((e) => e.file === "result.green-all.json").json;
const greenOk = { ...structuredClone(green), display: { ...green.display, color_rgb: LEVEL_RGB.green } };

test("T41 wording: no verified/confirmed/accurate while calibrating (every rendered string)", () => {
  const item = { capture_id: CID, level: "green", audit: true, state: "inserted", created_at: "2026-12-21T11:00:00Z", result: greenOk };
  for (const tab of ["review", "audit", "inbox"]) {
    const msgs = render(baseState({ tab, audit: [item], selected: { audit: CID },
      analysis: { result: greenOk, analyzed: { clip_id: 5, file_path: "/a.wav", name: "a" } } }));
    const text = msgs.flat().join(" ");
    assert.ok(!/(?<!not )verified|confirmed|accurate/i.test(text), text);
    if (tab === "audit") assert.match(text, /1 in 5 greens are audited/);
    assert.match(text, /green, calibrating, not verified/);
  }
});

test("T13 service down: counts are ?, buttons off, never 'Nothing to review'", () => {
  const msgs = render(baseState({ service: { ok: false, listsAt: Date.parse("2026-12-21T11:58:00Z") } }));
  const get = (w) => msgs.filter((m) => m[0] === w);
  assert.equal(get("counts")[0][1], "Review ? | Audit ? | Inbox ?");
  assert.ok(!msgs.flat().join(" ").includes("Nothing to review"));
  assert.match(get("status")[0][1], /service down, lists may be stale \(last update 2 min ago\)/);
  assert.ok(get("button").every((b) => b[2] === 0 || b[1] === "cancel_all"));
  const ok = render(baseState());
  assert.ok(ok.flat().join(" ").includes("Nothing to review."));
  assert.equal(ok.find((m) => m[0] === "counts")[1], "Review 0 (0 red, 0 yellow) | Audit 0 | Inbox 0");
});

test("T37 large inbox: first 50 + 'show more' + total", () => {
  const inbox = Array.from({ length: 500 }, (_, i) => ({ capture_id: `c${i}`, level: "yellow", state: "inboxed",
    created_at: new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString() }));
  const msgs = render(baseState({ tab: "inbox", inbox }));
  const rows = msgs.filter((m) => m[0] === "list" && m[1] === "append");
  assert.equal(rows.length, 51);
  assert.match(rows.at(-1)[2], /show more \(50 of 500\)/);
  assert.match(msgs.find((m) => m[0] === "counts")[1], /Inbox 500/);
});

test("T27 observer: Insert and Insert all off with the reason; T71 waiting-for-lease text", () => {
  const inbox = [{ capture_id: CID, level: "red", state: "inboxed", created_at: "2026-12-21T11:00:00Z" }];
  const msgs = render(baseState({ tab: "inbox", inbox, selected: { inbox: CID }, lease: { observer: true, waitS: 42 }, brainStatus: "observer" }));
  const btn = (n) => msgs.find((m) => m[0] === "button" && m[1] === n)[2];
  assert.equal(btn("insert"), 0); assert.equal(btn("insert_all"), 0); assert.equal(btn("dismiss"), 1);
  assert.match(msgs.find((m) => m[0] === "note")[1], /another set holds the inserter lease/);
  assert.match(msgs.find((m) => m[0] === "status")[1], /waiting for lease \(42 s\)/);
});

test("F17 A4: an audited wrong green shows a red banner until acknowledged", () => {
  let msgs = render(baseState({ wrongGreen: { count: 1, acked: 0 } }));
  assert.match(msgs.find((m) => m[0] === "banner")[1], /A green was wrong/);
  msgs = render(baseState({ wrongGreen: { count: 1, acked: 1 } }));
  assert.equal(msgs.find((m) => m[0] === "banner")[1], "");
  msgs = render(baseState({ wrongGreen: { count: 2, acked: 1 } }));
  assert.match(msgs.find((m) => m[0] === "banner")[1], /\(2 so far\)/);
});

// ------------------------------------------------------------------ T52 / T53 / T56 / T57
test("T52/T53 not analyzable: none, MIDI, unsaved (red UNSAVED_CLIP), bad paths", () => {
  assert.match(analyzable({ kind: "none" }).message, /Select an audio clip/);
  assert.match(analyzable({ kind: "midi", clip_id: 3 }).message, /cannot analyze: this is a MIDI clip/);
  const u = analyzable({ kind: "audio", clip_id: 3, file_path: null });
  assert.equal(u.code, "UNSAVED_CLIP"); assert.equal(u.level, "red"); assert.match(u.message, /red UNSAVED_CLIP/);
  assert.equal(analyzable({ kind: "audio", clip_id: 3, file_path: "rel/a.wav" }).ok, false);
  assert.equal(analyzable({ kind: "audio", clip_id: 3, file_path: "/a/../b.wav" }).ok, false);
  assert.equal(analyzable({ kind: "audio", clip_id: 3, file_path: "/Users/me/My Song's \"mix\" & more – ü.aif" }).ok, true);
});

test("m4 region: unwarped markers are seconds; warped markers map through the warp markers; whole file when unsure", () => {
  const base = { kind: "audio", sample_length: 44100 * 20, sample_rate: 44100 };
  assert.deepEqual(regionFromClip({ ...base, warping: 0, start_marker: 2, end_marker: 10 }).region, { start_s: 2, end_s: 10 });
  assert.equal(regionFromClip({ ...base, warping: 0, start_marker: 0, end_marker: 20 }).region, null, "whole file -> no region");
  const wm = [{ beat_time: 0, sample_time: 0.25 }, { beat_time: 32, sample_time: 16.25 }, { beat_time: 32.03125, sample_time: 16.27 }];
  assert.equal(beatToSeconds(8, wm), 4.25);
  assert.deepEqual(regionFromClip({ ...base, warping: 1, warp_markers: wm, start_marker: 0, end_marker: 16 }).region, { start_s: 0.25, end_s: 8.25 });
  assert.equal(regionFromClip({ ...base, warping: 1, warp_markers: wm.slice(0, 1), start_marker: 0, end_marker: 16 }).region, null);
  assert.equal(regionFromClip({ ...base, warping: 0, start_marker: 2, end_marker: 30 }).region, null, "past the file end: whole file, never clamped");
  assert.equal(regionFromClip({ kind: "audio" }).region, null);
});

test("T57 drop: audio files analyzed (first of many), folders/.als/.amxd/non-audio refused, file:// and HFS forms", () => {
  assert.deepEqual(normalizeDrop(["/Users/me/a.wav"]), { ok: true, path: "/Users/me/a.wav", note: "" });
  assert.equal(normalizeDrop(["file:///Users/me/My%20Song.aiff"]).path, "/Users/me/My Song.aiff");
  assert.equal(normalizeDrop(["Macintosh HD:/Users/me/a.flac"]).path, "/Users/me/a.flac");
  assert.equal(normalizeDrop(["/Users/me/My", "Song.wav"]).path, "/Users/me/My Song.wav", "Max split the path at a space");
  for (const ext of ["mp3", "m4a", "flac", "aif"]) assert.equal(normalizeDrop([`/x/a.${ext}`]).ok, true, ext);
  const three = normalizeDrop(["/x/a.txt", "/x/b.wav", "/x/c.wav"]);
  assert.equal(three.path, "/x/b.wav"); assert.match(three.note, /first audio file of 3/);
  assert.match(normalizeDrop(["/Users/me/Folder/"]).message, /a folder/);
  assert.match(normalizeDrop(["/Users/me/Folder"]).message, /a folder/);
  assert.match(normalizeDrop(["/x/set.als"]).message, /a Live set/);
  assert.match(normalizeDrop(["/x/dev.amxd"]).message, /a device/);
  assert.match(normalizeDrop(["/x/notes.txt"]).message, /not an audio file/);
  assert.equal(normalizeDrop(["/x/../y.wav"]).ok, false);
  assert.equal(normalizeDrop([]).ok, false);
});

// ------------------------------------------------------------------ T08 / T09 / T16 / T60 Apply plan
const SEL = { clip_id: 42, file_path: "/Users/me/loop.wav", name: "loop", warp_markers: [{ beat_time: 0, sample_time: 0 }, { beat_time: 8, sample_time: 4 }, { beat_time: 8.03125, sample_time: 4.01 }] };
const plan = (result, o = {}) => planApply({ result, analyzed: SEL, id: "a1", ...o });

test("T08 property over every valid result example: refuse iff colour/name flags disagree with the level", () => {
  for (const { file, json } of examples("valid", "result")) {
    const p = plan(json);
    const colorOk = json.display.color_rgb === LEVEL_RGB[json.level];
    if (!colorOk) {
      assert.equal(p.ok, false, file); assert.equal(p.code, "COLOR_MISMATCH", file);   // e.g. result.green-all.json (3854650)
      continue;
    }
    assert.ok(p.ok, `${file}: ${p.message}`);
    const color = p.request.ops.find((o) => o[0] === "set_clip_color")[2];
    const name = p.request.ops.find((o) => o[0] === "set_clip_name")[2];
    assert.equal(color, LEVEL_RGB[p.level], file);
    if (p.level === "green") assert.ok(!/[?!]/.test(name), file); else assert.ok(/[?!]/.test(name), file);
    if (json.level !== "green") assert.notEqual(color, LEVEL_RGB.green, file);
  }
});

test("T08 mutations: a non-green with a green colour, a ?-less yellow name, a green with ? are refused (no ops)", () => {
  const y = structuredClone(RESULT);
  assert.equal(plan({ ...y, display: { ...y.display, color_rgb: LEVEL_RGB.green } }).code, "COLOR_MISMATCH");
  assert.equal(plan({ ...y, display: { ...y.display, clip_name: "174 BPM · C maj" } }).code, "NAME_FLAG_MISMATCH");
  assert.equal(plan({ ...greenOk, display: { ...greenOk.display, clip_name: "120 BPM? · C maj" } }).code, "NAME_FLAG_MISMATCH");
  assert.equal(plan({ ...greenOk, warp: { mode: "none" } }).code, "NO_WARP");
});

test("T09 no green from unscored data: missing/unknown level, or another analyzer version", () => {
  for (const lv of [undefined, null, "amber"]) assert.equal(plan({ ...greenOk, level: lv }).code, "NO_LEVEL");
  assert.equal(plan({ ...greenOk, key: { ...greenOk.key, level: null } }).code, "NO_LEVEL");
  assert.equal(plan(greenOk, { healthVersion: "9.9.9" }).code, "VERSION_MISMATCH");
  assert.equal(plan(greenOk, { healthVersion: greenOk.analyzer_version.service }).ok, true);
});

test("T16 Apply ops: only selected-clip ops, never create/find/track name; request passes validateRequest", () => {
  const p = plan(greenOk);
  const names = p.request.ops.map((o) => o[0]);
  assert.deepEqual(names, ["set_warping", "remove_existing_warp_markers", "add_warp_marker", "add_warp_marker", "set_clip_color", "set_clip_name", "readback"]);
  assert.ok(p.request.ops.every((o) => o[0] === "readback" || o[1] === "$selected_clip"));
  assert.deepEqual(p.request.expect, { clip_id: 42, file_path: "/Users/me/loop.wav" });
  assert.equal(p.request.mode, "apply");
});

test("T60 warp none: no warping, no markers, red, '?' name; m5 analysis failure only prefixes '? ' (idempotent)", () => {
  const failed = examples("valid", "result").find((e) => e.file === "result.t17-analysis-failed.json").json;
  const p = plan(failed);
  assert.ok(p.ok, p.message);
  assert.deepEqual(p.request.ops.map((o) => o[0]), ["set_clip_color", "set_clip_name", "readback"]);
  assert.equal(p.name, "? loop"); assert.equal(p.level, "red");
  assert.equal(failedExistingName("? loop"), "? loop");
  assert.equal(failedExistingName(""), "?");
  const wu = structuredClone(RESULT);
  wu.warp = { mode: "none" }; wu.level = "red"; wu.bpm.level = "red"; wu.bpm.reasons = ["WARP_UNAVAILABLE"]; wu.display = { ...wu.display, color_rgb: LEVEL_RGB.red };
  const q = plan(wu);
  assert.ok(q.ok, q.message);
  assert.ok(!q.request.ops.some((o) => o[0] === "set_warping" || o[0] === "add_warp_marker"));
  assert.match(q.name, /\?/);
});

test("T17 confirm needed iff more than 2 real markers (tail excluded)", () => {
  assert.equal(plan(greenOk).needsConfirm, false);
  const four = { ...SEL, warp_markers: [...SEL.warp_markers, { beat_time: 9, sample_time: 5 }] };
  assert.equal(planApply({ result: greenOk, analyzed: four, id: "x" }).needsConfirm, true);
  assert.equal(planApply({ result: failedResult(), analyzed: four, id: "x" }).needsConfirm, false, "no markers written, no prompt");
});
function failedResult() { return examples("valid", "result").find((e) => e.file === "result.t17-analysis-failed.json").json; }

test("A3 overrides: x2 rescales beats (octave only), key pick renames; a corrected green is yellow with '?'", () => {
  const p = plan(greenOk, { override: { bpm: "double", key: "A minor" } });
  assert.ok(p.ok, p.message);
  const marks = p.request.ops.filter((o) => o[0] === "add_warp_marker");
  assert.deepEqual(marks.map((o) => o[2]), greenOk.warp.markers.map((m) => m.beat_time * 2));
  assert.deepEqual(marks.map((o) => o[3]), greenOk.warp.markers.map((m) => m.sample_time));
  assert.equal(p.level, "yellow");
  assert.match(p.name, /^240 BPM · A min \?$/);
  assert.equal(p.labelled, true);
  const y = plan(RESULT, { override: { bpm: "half" } });
  assert.match(y.name, /^87 BPM · C maj \?$/);
  assert.equal(y.level, "yellow");
  assert.equal(plan(RESULT, { override: { bpm: "x3" } }).code, "BAD_OVERRIDE");
  assert.equal(plan(failedResult(), { override: { bpm: "double" } }).ok, false);
  assert.equal(plan(greenOk).labelled, false, "T62: a plain Apply is not a label");
});

test("T61 Apply says which name it replaces", () => {
  assert.equal(plan(greenOk).replacesName, "loop");
  assert.equal(planApply({ result: greenOk, analyzed: { ...SEL, name: greenOk.display.clip_name }, id: "x" }).replacesName, null);
});

test("T76 300-marker DRIFT_SEVERE Apply plan is valid and ordered", () => {
  const r = structuredClone(RESULT);
  r.warp = { mode: "markers", markers: Array.from({ length: 300 }, (_, i) => ({ beat_time: i, sample_time: 0.1 + i * 0.5 })) };
  const p = plan(r);
  assert.ok(p.ok, p.message);
  assert.equal(p.request.ops.filter((o) => o[0] === "add_warp_marker").length, 300);
  assert.equal(sanitizeName(p.name), p.name);
});

test("T100 analyze-request bodies the panel builds validate (region optional)", () => {
  const id = rid();
  assert.deepEqual(validate("analyze-request", { request_id: id, path: "/a b/c.wav" }), []);
  assert.deepEqual(validate("analyze-request", { request_id: id, path: "/a.wav", region: { start_s: 0.25, end_s: 8.25 } }), []);
});

test("legend: shared file has the five entries; the (i) toggle shows and hides it", async () => {
  const { LEGEND, legendText } = await import("../../src/node/ui.mjs");
  const fs = await import("node:fs");
  const shared = JSON.parse(fs.readFileSync(new URL("../../../contracts/ui/legend.v1.json", import.meta.url), "utf8"));
  assert.deepEqual(LEGEND, shared, "the panel reads the shared file, not its fallback");
  assert.deepEqual(shared.items.map((i) => i.id), ["green", "yellow", "red", "service_down", "bundling"]);
  const txt = legendText();
  for (const s of ["confident: no banner", "check this: banner, no sound", "immediate banner, plus a sound if enabled",
    "about 3 min", "within 10 s", "a red always gets its own banner"]) assert.ok(txt.includes(s), s);
  assert.equal(render(baseState()).find((m) => m[0] === "legend")[1], "");
  assert.equal(render(baseState({ legendOpen: true })).find((m) => m[0] === "legend")[1], txt);
});
