// Node side of the spike device (#123). Writes the test WAVs and the report; never touches Ableton folders.
//   fixtures_req  -> writes tone WAVs (−40 dBFS) to ~/Library/Application Support/CrateCapture/spike/, replies "fixtures <json>"
//   log <line>    -> appends to spike-log.txt
//   report <json> -> spike-report.json + spike-report.md (partial, after every step)
//   done <json>   -> same, final
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tone } from "./wavio.mjs";

export function supportDir(home = os.homedir()) { return path.join(home, "Library", "Application Support", "CrateCapture"); }

export function writeFixtures(dir) {
  const d = path.join(dir, "spike");
  fs.mkdirSync(d, { recursive: true });
  const out = { tone3s: path.join(d, "tone-40dBFS-3s-44k.wav"), tone3min: path.join(d, "tone-40dBFS-180s-48k.wav"),
    toneUnicode: path.join(d, "Café del Mar — Señorita ü.wav".normalize("NFC")) };
  if (!fs.existsSync(out.toneUnicode)) fs.writeFileSync(out.toneUnicode, tone({ seconds: 3, sampleRate: 44100, dbfs: -40 }));
  if (!fs.existsSync(out.tone3s)) fs.writeFileSync(out.tone3s, tone({ seconds: 3, sampleRate: 44100, dbfs: -40 }));
  if (!fs.existsSync(out.tone3min)) fs.writeFileSync(out.tone3min, tone({ seconds: 180, sampleRate: 48000, dbfs: -40 }));
  return out;
}

const yn = (v) => (v === undefined ? "?" : v);
const f = (v, d = 3) => (typeof v === "number" && isFinite(v) ? String(Math.round(v * 10 ** d) / 10 ** d) : String(v));

export function reportMarkdown(r) {
  const L = [];
  const s = r.summary ?? {};
  L.push(`# Spike report (#123), ${r.finished_at ? "final" : "PARTIAL (still running or interrupted)"}`, "");
  L.push(`Started ${r.started_at}${r.finished_at ? `, finished ${r.finished_at}` : ""}. Harness ${r.version}.`, "");
  if (r.env) {
    const e = r.env;
    L.push(`Live ${e.live}, tempo ${e.tempo}, sig ${JSON.stringify(e.sig)}, ${e.tracks} tracks at start, empty set: **${e.empty_set}**` +
      ` (${e.set_clips} clips, ${e.set_armed} armed). Track.create_audio_clip listed: ${e.track_has_create_audio_clip}.` +
      ` Song.begin_undo_step listed: ${e.song_has_begin_undo_step}.`, "");
  }
  L.push("## Verdicts", "", "| Spike | Result |", "|---|---|");
  L.push(`| S1 clip lands at pos, warping=0 and looping=0 stick (all states run) | **${yn(s.S1)}** |`);
  L.push(`| S1 create_audio_clip returns a non-zero id | ${yn(s.S1_id_nonzero)} |`);
  L.push(`| S1 warping right after create (1 = auto-warped by prefs) | ${JSON.stringify(s.S1_auto_warped ?? [])} |`);
  L.push(`| S1 pre-existing tracks unchanged | ${yn(s.S1_others_unchanged)} |`);
  L.push(`| S2 visible undo steps per plain insert | ${yn(s.S2_steps)} (presses match: ${yn(r.manual?.s2_presses_match_steps)}) |`);
  L.push(`| S2b steps with begin/end_undo_step | ${yn(s.S2b_steps)} (presses match: ${yn(r.manual?.s2b_presses_match_steps)}) |`);
  L.push(`| S3 Live came to front / dropout or CPU red / view scrolled | ${yn(r.manual?.s3_live_came_to_front)} / ${yn(r.manual?.s3_dropout_or_cpu_red)} / ${yn(r.manual?.s3_view_scrolled_to_new_track)} |`);
  L.push(`| S3 create_audio_clip time, 3-min 48 k file | ${yn(s.S3_insert_ms)} ms |`);
  L.push(`| S6 snapshot / path scan on this set (${r.S6?.tracks ?? "?"} tracks, ${r.S6?.arrangement_clips ?? "?"} clips) | ${yn(s.S6_snapshot_ms)} ms / ${yn(s.S6_path_scan_ms)} ms |`);
  L.push(`| S7 Live's file_path for a non-ASCII name: exact / NFC-equal / NFD | ${yn(s.S7_path_equal)} / ${yn(s.S7_path_equal_nfc)} / ${yn(r.S7?.path_is_nfd)} |`);
  L.push(`| S5a stopped: clip at the clicked bar 17 (±1 beat) | **${yn(s.S5a)}** |`);
  L.push(`| S5b playing: clip at the Record-time beat (±1 beat) | **${yn(s.S5b)}** |`, "");
  L.push("## Inserts", "", "| Run | Requested | Landed | call ms | returned | diff id | warping init→final | looping final | view | playing | back_to_arr | selected new | others same | ok |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  if (r.S7) L.push("", `S7 sent \`${JSON.stringify(r.S7.path_sent)}\`, Live reports \`${JSON.stringify(r.S7.path_live)}\`.`, "");
  const all = [...(r.S1 ?? []), ...(r.S7 ? [r.S7] : []), ...(r.S3 ?? []), ...(r.S5 ?? []).filter((x) => x.final || x.error), ...(r.S2 ?? []).map((u) => u.insert)];
  for (const x of all) {
    L.push(`| ${x.label} | ${f(x.pos_beats)} | ${x.final ? f(x.final.start_time) : "-"} | ${yn(x.call_ms)} | ${x.returned ?? "-"} | ${(x.diff_ids ?? []).join(",")} |` +
      ` ${x.initial ? x.initial.warping : "-"}→${x.final ? x.final.warping : "-"} | ${x.final ? x.final.looping : "-"} | ${x.before?.focused_view ?? "-"} |` +
      ` ${x.before?.is_playing ?? "-"} | ${x.before?.back_to_arranger ?? "-"}→${x.after?.back_to_arranger ?? "-"} | ${yn(x.selected_new_track)} | ${yn(x.others_unchanged)} |` +
      ` ${x.ok ? "yes" : "**no**"}${x.error ? ` ${x.error}` : ""} |`);
  }
  L.push("", "## S5 playhead", "");
  for (const x of r.S5 ?? []) {
    if (x.label === "S5a stopped playhead") {
      L.push(`- S5a: after the click, current_song_time ${f(x.clicked_state?.current_song_time)}, start_time ${f(x.clicked_state?.start_time)};` +
        ` clip at ${x.final ? f(x.final.start_time) : "-"}, expected ${x.expected_beats}.`);
    } else if (x.label === "S5b record-time beat") {
      L.push(`- S5b: Record beat ${f(x.record_beat)}, insert ${x.waited_ms} ms later when the playhead read ${f(x.playhead_at_insert)}; clip at ${x.final ? f(x.final.start_time) : "-"} (drift ${f(x.drift_beats)} beats).`);
    } else if (x.state) {
      L.push(`- ${x.label}: current_song_time ${f(x.state.current_song_time)}, start_time ${f(x.state.start_time)}.`);
    }
  }
  L.push("", "## S2 undo transitions", "");
  for (const u of r.S2 ?? []) {
    L.push(`- ${u.label}: start "${u.start_state}"; ` + (u.transitions.length ? u.transitions.map((t) => `${t.ms} ms "${t.state}"`).join(" → ") : "no change seen") +
      (u.timed_out ? " (timed out)" : "") + (u.stopped_by_user ? " (stopped by Continue)" : ""));
  }
  if (r.skipped?.length) L.push("", "## Skipped", "", ...r.skipped.map((x) => `- ${x}`));
  if (r.errors?.length) L.push("", "## Errors", "", ...r.errors.map((x) => `- ${x}`));
  L.push("", "Raw data: spike-report.json next to this file.", "");
  return L.join("\n");
}

export function writeReport(dir, json) {
  const r = typeof json === "string" ? JSON.parse(json) : json;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "spike-report.json"), JSON.stringify(r, null, 2));
  fs.writeFileSync(path.join(dir, "spike-report.md"), reportMarkdown(r));
  return path.join(dir, "spike-report.md");
}

export async function startInMax() {
  const Max = (await import("max-api")).default;
  const dir = supportDir();
  const sendFixtures = () => {
    try { Max.outlet("fixtures", JSON.stringify(writeFixtures(dir))); } catch (e) { Max.post(`spike: could not write WAVs: ${e.message}`); }
  };
  Max.addHandler("fixtures_req", sendFixtures);
  Max.addHandler("log", (...a) => { try { fs.appendFileSync(path.join(dir, "spike-log.txt"), `${new Date().toISOString()} ${a.join(" ")}\n`); } catch {} });
  const rep = (final) => (...a) => {
    try { const p = writeReport(dir, a.join(" ")); if (final) Max.post(`spike report: ${p}`); } catch (e) { Max.post(`spike: report failed: ${e.message}`); }
  };
  Max.addHandler("report", rep(false));
  Max.addHandler("done", rep(true));
  fs.mkdirSync(dir, { recursive: true });
  sendFixtures();
}
