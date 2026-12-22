// F6b redelivery (review S2): an insert event marked `redelivery: true` may have been started by an earlier
// lease holder. Before inserting, the brain flags the empty track it may have left (rename + red, never
// deleted); find_clip_by_path still dedupes a finished clip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rig, waitFor, newTracks } from "../node/harness.mjs";

test("redelivery: an empty track left by the earlier holder is flagged, then the capture is inserted once", async () => {
  const r = await rig();
  try {
    r.fake.newTrack("Artist – Title");                    // left by a holder that died mid-insert
    const ev = r.addCapture({ level: "yellow" });
    ev.redelivery = true;
    r.brain.start();
    await waitFor(() => r.uiCalls.some(([n]) => n === "onInserted"), 5000, "inserted");
    const names = newTracks(r.fake).map((t) => t.name);
    assert.deepEqual(names, ["? capture failed", "Artist – Title"]);
    assert.ok(r.uiCalls.some(([n, a]) => n === "onWarning" && a.code === "ORPHAN_FLAGGED"));
  } finally { await r.done(); }
});

test("redelivery: a clip the earlier holder finished is not inserted again (find_clip_by_path)", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture({ level: "green" });
    r.brain.start();
    await waitFor(() => r.uiCalls.filter(([n]) => n === "onInserted").length === 1, 5000, "first insert");
    const before = r.fake.tracks.length;
    // the earlier holder's ack was lost: the service redelivers the same capture
    r.svc.append("capture.insert", ev.capture_id, ev.payload).redelivery = true;
    await waitFor(() => r.uiCalls.filter(([n]) => n === "onInserted" || n === "onInsertFailed").length === 2, 5000, "second");
    assert.equal(r.fake.tracks.length, before, "no second track");
    assert.equal(newTracks(r.fake).filter((t) => t.name === "? capture failed").length, 0, "a track with the clip is never flagged");
  } finally { await r.done(); }
});

test("no redelivery flag: no cleanup op runs before an insert", async () => {
  const r = await rig();
  try {
    r.addCapture({ level: "green" });
    r.brain.start();
    await waitFor(() => r.uiCalls.some(([n]) => n === "onInserted"), 5000, "inserted");
    assert.ok(!r.log.some(([, m]) => /redelivery/.test(m)), "no redelivery check logged");
    assert.equal(newTracks(r.fake).length, 1);
  } finally { await r.done(); }
});
