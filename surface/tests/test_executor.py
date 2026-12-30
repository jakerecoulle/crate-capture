"""Executor tests on the fake Live: the same cases as device/test/lom/lom.test.mjs, for the Python port.
Run: python3 -m unittest discover -s surface/tests -t surface"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from CrateCapture import executor as X  # noqa: E402
from CrateCapture.executor import Executor, validate  # noqa: E402
from tests.fake_live import FakeSong, FakeTrack, FakeView  # noqa: E402

P = "/x/drops/2026-12/0190a1b2-c3d4-7e5f-8a9b-000000000001/Tab name.wav"


def insert_req(rid="d1.1", pos="playhead", path=P, reuse=None, expires_at=None, name=None):
    ops = [["find_arrangement_clip_by_path", path], reuse or ["create_audio_track"]]
    if name:
        ops.append(["set_track_name", "$track", name])
    ops += [["create_arrangement_clip", "$track", pos, path], ["set_unwarped", "$clip"], ["readback", {}]]
    r = {"id": rid, "mode": "insert", "ops": ops}
    if expires_at is not None:
        r["expires_at"] = expires_at
    return r


class Harness(object):
    """A virtual clock and the timers Live's tick would run."""

    def __init__(self, **opts):
        self.t = 1000000
        self.timers = []
        self.song = FakeSong(**opts)
        self.view = FakeView()
        self.ex = Executor(self.song, self.view, later=self.later, clock=lambda: self.t)
        self.results = []

    def later(self, ms, fn):
        self.timers.append((self.t + ms, len(self.timers), fn))

    def settle(self, limit=10000):
        while self.timers and limit:
            limit -= 1
            self.timers.sort(key=lambda x: (x[0], x[1]))
            at, _, fn = self.timers.pop(0)
            self.t = max(self.t, at)
            fn()

    def run(self, req):
        self.ex.submit(req, self.results.append)
        self.settle()
        return self.results[-1]


class InsertTests(unittest.TestCase):
    def test_insert_new_track_at_end_unwarped_one_undo_step(self):
        h = Harness()
        h.song.current_song_time = 64.0
        r = h.run(insert_req())
        self.assertEqual(r["status"], "ok", r)
        rb = r["readback"]
        self.assertEqual(rb["track_index"], 2)
        self.assertEqual(rb["start_beat"], 64.0)
        self.assertEqual((rb["warping"], rb["looping"]), (0, 0))
        self.assertTrue(rb["others_unchanged"])
        self.assertEqual(rb["file_path"], P)
        self.assertTrue(rb["arranger_visible"])
        self.assertEqual(len(h.song.tracks), 3)
        self.assertEqual(h.song.undo_log, ["begin", "end"])   # one undo step for the whole insert
        self.assertEqual(r["engine"], "surface")
        self.assertEqual(r["song"]["tempo"], 120.0)

    def test_song_getter_follows_a_new_set(self):
        h = Harness()
        cur = [h.song]
        h.ex = Executor(lambda: cur[0], h.view, later=h.later, clock=lambda: h.t)
        self.assertEqual(h.run(insert_req())["status"], "ok")
        cur[0] = FakeSong(existing=5)
        r = h.run(insert_req(rid="d1.2"))
        self.assertEqual(r["status"], "ok")   # the new set does not hold the clip: a new insert, no duplicate
        self.assertEqual(r["readback"]["track_index"], 5)

    def test_position_beats_and_clamp(self):
        h = Harness()
        self.assertEqual(h.run(insert_req(pos=16))["readback"]["start_beat"], 16.0)
        r = h.run(insert_req(rid="d2.1", pos=-5, path=P.replace("000000000001", "000000000002")))
        self.assertEqual(r["readback"]["start_beat"], 0.0)
        r = h.run(insert_req(rid="d3.1", pos=1e9, path=P.replace("000000000001", "000000000003")))
        self.assertEqual(r["readback"]["start_beat"], X.MAX_BEATS)

    def test_late_unwarp_is_asked_again(self):
        h = Harness(late_unwarp=1)
        r = h.run(insert_req())
        self.assertEqual(r["status"], "ok", r)
        self.assertEqual(r["readback"]["looping"], 0)

    def test_warp_stuck_keeps_clip_and_does_not_flag(self):
        h = Harness(warp_stuck=True)
        t0 = h.t
        r = h.run(insert_req())
        self.assertEqual(r["error"]["code"], "WARP_STUCK")
        self.assertNotIn("flagged_track", r)
        self.assertTrue(r["readback"]["clip_id"])
        self.assertGreaterEqual(h.t - t0, X.UNWARP_RETRIES * X.UNWARP_RETRY_MS)
        self.assertEqual(len(h.song.tracks[2].arrangement_clips), 1)

    def test_duplicate_makes_no_track(self):
        h = Harness()
        self.assertEqual(h.run(insert_req())["status"], "ok")
        r = h.run(insert_req(rid="d1.2"))
        self.assertEqual(r["status"], "duplicate")
        self.assertEqual(r["readback"]["track_index"], 2)
        self.assertEqual(len(h.song.tracks), 3)

    def test_queue_runs_in_order(self):
        h = Harness()
        h.ex.submit(insert_req(), h.results.append)
        h.ex.submit(insert_req(rid="d1.2"), h.results.append)
        h.settle()
        self.assertEqual([r["status"] for r in h.results], ["ok", "duplicate"])

    def test_clip_create_failed_flags_our_track_red(self):
        h = Harness(clip_fail="Could not read audio file")
        r = h.run(insert_req())
        self.assertEqual(r["error"]["code"], "CLIP_CREATE_FAILED")
        self.assertIn("Could not read", r["error"]["message"])
        self.assertEqual(r["flagged_track"], X.TRACK_FAILED_NAME)
        t = h.song.tracks[2]
        self.assertEqual((t.name, t.color), (X.TRACK_FAILED_NAME, X.RED_RGB))
        self.assertEqual(r["flagged"]["orig_name"], "3 Audio")
        self.assertEqual(len(h.song.tracks), 3)   # nothing deleted

    def test_recording_refused_before_any_change(self):
        h = Harness()
        h.song.record_mode, h.song.is_playing = True, True
        r = h.run(insert_req())
        self.assertEqual(r["error"]["code"], "RECORDING")
        self.assertEqual(h.song.changes, [])
        self.assertEqual(h.song.undo_log, [])

    def test_tracks_changed(self):
        h = Harness()
        # another track gains an arrangement clip while ours is being made (e.g. the user records)
        h.song.on_create_track = lambda song: song._tracks[0]._arr.append(object())
        r = h.run(insert_req())
        self.assertEqual(r["error"]["code"], "TRACKS_CHANGED")
        self.assertFalse(r["readback"]["others_unchanged"])

    def test_readback_mismatch(self):
        h = Harness(clip_offset=4.0)
        r = h.run(insert_req(pos=8))
        self.assertEqual(r["error"]["code"], "READBACK_MISMATCH")
        self.assertEqual(r["readback"]["start_beat"], 12.0)

    def test_nfd_path_matches_and_dedupes(self):
        p = "/x/drops/2026-12/0190a1b2-c3d4-7e5f-8a9b-000000000009/Cafe\u0301 Ole\u0301.wav"
        p = p.replace("Cafe\u0301 Ole\u0301", "Caf\u00e9 Ol\u00e9")
        h = Harness(nfd_paths=True)
        self.assertEqual(h.run(insert_req(path=p))["status"], "ok")
        self.assertEqual(h.run(insert_req(rid="x.2", path=p))["status"], "duplicate")

    def test_group_tracks_and_midi_clips_are_skipped(self):
        h = Harness()
        h.song._tracks.insert(0, FakeTrack(h.song, "Group", group=True))
        midi = FakeTrack(h.song, "MIDI")
        from tests.fake_live import FakeClip
        midi._arr.append(FakeClip(h.song, "", 0, audio=False))
        h.song._tracks.insert(1, midi)
        r = h.run(insert_req())
        self.assertEqual(r["status"], "ok", r)
        self.assertEqual(r["readback"]["track_index"], 4)

    def test_set_track_name(self):
        h = Harness()
        r = h.run(insert_req(name="Tab name"))
        self.assertEqual(r["readback"]["track_name"], "Tab name")

    def test_track_create_failed(self):
        h = Harness(track_create_fail=True)
        r = h.run(insert_req())
        self.assertEqual(r["error"]["code"], "TRACK_CREATE_FAILED")


class DeadlineTests(unittest.TestCase):
    def test_expired_before_any_change(self):
        h = Harness()
        r = h.run(insert_req(expires_at=h.t - 1))
        self.assertEqual(r["error"]["code"], "EXPIRED")
        self.assertEqual(h.song.changes, [])

    def test_abort_before_run(self):
        h = Harness()
        h.ex.abort("d1.1")
        r = h.run(insert_req())
        self.assertEqual(r["error"]["code"], "EXPIRED")
        self.assertEqual(h.ex.aborted, {})

    def test_deadline_between_track_and_clip_flags_track(self):
        h = Harness()
        h.song.on_create_track = lambda song: setattr(h, "t", h.t + 50)
        r = h.run(insert_req(expires_at=h.t + 10))
        self.assertEqual(r["error"]["code"], "EXPIRED")
        self.assertEqual(r["error"]["op"], "create_arrangement_clip")
        self.assertEqual(r["flagged_track"], X.TRACK_FAILED_NAME)

    def test_abort_ttl_and_cap(self):
        h = Harness()
        for i in range(70):
            h.ex.abort("a%d" % i)
            h.t += 1
        self.assertEqual(len(h.ex.aborted), X.ABORT_MAX)
        h.t += X.ABORT_TTL_MS + 1
        h.ex.abort("late")
        self.assertEqual(list(h.ex.aborted), ["late"])


class ReuseTests(unittest.TestCase):
    def test_reuse_flagged_track(self):
        h = Harness(clip_fail="nope")
        r = h.run(insert_req())
        fl = r["flagged"]
        h.song.clip_fail = None
        r2 = h.run(insert_req(rid="d1.2", reuse=["reuse_track", fl["track_id"], fl["orig_name"], fl["orig_color"]]))
        self.assertEqual(r2["status"], "ok", r2)
        self.assertTrue(r2["reused_track"])
        self.assertEqual(len(h.song.tracks), 3)
        self.assertEqual(h.song.tracks[2].name, "3 Audio")

    def test_foreign_track_id_makes_a_new_track(self):
        h = Harness()
        h.run({"id": "s", "mode": "status", "ops": [["song_status"]]})
        foreign = h.ex.ids.of(h.song.tracks[0])
        r = h.run(insert_req(reuse=["reuse_track", foreign, "x", 0]))
        self.assertEqual(r["status"], "ok")
        self.assertFalse(r["reused_track"])
        self.assertEqual(len(h.song.tracks), 3)
        self.assertEqual(h.song.tracks[0].name, "1 Audio")


class GuardAndValidationTests(unittest.TestCase):
    def test_validation(self):
        self.assertEqual(validate({"id": "a", "ops": [["warp", 1]]})["code"], "OP_NOT_ALLOWED")
        self.assertIn("before it exists", validate({"id": "a", "ops": [["create_arrangement_clip", "$track", 0, "/a.wav"]]}))
        self.assertIn("absolute path", validate({"id": "a", "ops": [["create_audio_track"], ["create_arrangement_clip", "$track", 0, "a.wav"]]}))
        self.assertIn("needs set_unwarped", validate({"id": "a", "ops": [["create_audio_track"], ["create_arrangement_clip", "$track", 0, "/a.wav"]]}))
        self.assertIn("first op", validate({"id": "a", "ops": [["create_audio_track"], ["find_arrangement_clip_by_path", "/a.wav"]]}))
        self.assertIn("last op", validate({"id": "a", "ops": [["readback", {}], ["create_audio_track"]]}))
        self.assertIn("not allowed in status", validate({"id": "a", "mode": "status", "ops": [["create_audio_track"]]}))
        self.assertIsNone(validate(insert_req()))
        h = Harness()
        r = h.run({"id": "bad", "ops": []})
        self.assertEqual(r["error"]["code"], "INVALID_OPS")
        self.assertEqual(h.song.changes, [])

    def test_guard_refuses_foreign_objects(self):
        h = Harness()
        ex = X.Exec({"id": "g", "ops": []}, lambda r: None)
        other = h.song.tracks[0]
        for fn in (lambda: h.ex._mut_set(ex, "track", other, "name", "x"),
                   lambda: h.ex._mut_call(ex, "track", other, "create_audio_clip", ["/a.wav", 0]),
                   lambda: h.ex._mut_call(ex, "song", h.song, "create_audio_track", [0]),
                   lambda: h.ex._mut_set(ex, "clip", other, "warping", False)):
            with self.assertRaises(X.LomError) as c:
                fn()
            self.assertEqual(c.exception.code, "GUARDRAIL")
        self.assertEqual(h.song.changes, [])

    def test_status_mode_reads_only(self):
        h = Harness()
        h.song.is_playing, h.song.current_song_time = True, 33.5
        r = h.run({"id": "p", "mode": "status", "ops": [["song_status"]]})
        self.assertEqual(r["status"], "ok")
        s = r["song"]
        self.assertEqual((s["playing"], s["song_beats"], s["sig"], s["record_mode"], s["tracks"]), (True, 33.5, [4.0, 4.0], 0, 2))
        self.assertEqual(h.song.changes, [])

    def test_crash_answers_and_queue_continues(self):
        h = Harness()
        h.ex._run_request = (lambda orig: (lambda req, done: (_ for _ in ()).throw(RuntimeError("boom")) if req.get("id") == "x" else orig(req, done)))(h.ex._run_request)
        h.ex.submit({"id": "x", "ops": [["create_audio_track"]]}, h.results.append)
        h.ex.submit(insert_req(), h.results.append)
        h.settle()
        self.assertEqual(h.results[0]["error"]["code"], "EXEC_CRASHED")
        self.assertEqual(h.results[1]["status"], "ok")


if __name__ == "__main__":
    unittest.main()
