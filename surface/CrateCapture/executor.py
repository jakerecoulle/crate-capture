"""Insert executor for the control surface: a Python port of device/src/live/lom.js (#181 spike).

Same requests, same results, same rules as lom.js, so Node's ingest code does not change:
  {id, mode:"insert", ops:[["find_arrangement_clip_by_path", p], ["create_audio_track"] | ["reuse_track", id, name, color],
       ["set_track_name", "$track", name], ["create_arrangement_clip", "$track", beats|"playhead", p],
       ["set_unwarped", "$clip"], ["readback", {}]]}
  {id, mode:"status", ops:[["song_status"]]}

Live rules this follows:
  * Every Live call runs on Live's main thread. The surface calls run_due() from its tick (update_display /
    schedule_message); nothing here starts a thread.
  * Requests run one at a time, never inside a Live notification.
  * Every mutation goes through guard(): only Song.create_audio_track(-1), name/colour/create_audio_clip on the
    track this request created, and warping/looping on the clip it created.
  * A failed insert never deletes anything: our own empty track is renamed "? capture failed" and coloured red.
  * While Live records in the Arrangement (record_mode and playing) an insert is refused with RECORDING before any
    change. Past expires_at, or after abort(id), no further mutating op starts (EXPIRED).

No import of Live here: the song and the application view are passed in, so tests use a fake.
"""

import time
import unicodedata

ENGINE = "surface"
VERSION = "v2-1-py"
UNWARP_RETRY_MS = 100
UNWARP_RETRIES = 10
MAX_BEATS = 1576800
RED_RGB = 0xFF3636
RED_INDEX = 14
TRACK_FAILED_NAME = "? capture failed"
TOL_BEAT = 1e-6
ABORT_TTL_MS = 600000
ABORT_MAX = 64

OPS = {
    "find_arrangement_clip_by_path": (["path"], "insert"),
    "create_audio_track": ([], "insert"),
    "reuse_track": (["num", "str", "num"], "insert"),
    "set_track_name": (["ref:$track", "str"], "insert"),
    "create_arrangement_clip": (["ref:$track", "pos", "path"], "insert"),
    "set_unwarped": (["ref:$clip"], "insert"),
    "readback": (["obj"], "insert"),
    "song_status": ([], "status"),
}


class LomError(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


def fail(code, message):
    raise LomError(code, message)


def now_ms():
    return int(time.time() * 1000)


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and v not in (float("inf"), float("-inf"))


def _finite(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f and f not in (float("inf"), float("-inf")) else None


# ---------------------------------------------------------------- validation (same messages as lom.js)
def validate(req):
    if not isinstance(req, dict):
        return "request is not an object"
    if not isinstance(req.get("id"), str) or not req.get("id"):
        return "request needs a string id"
    mode = req.get("mode", "insert")
    if mode not in ("insert", "status"):
        return "bad mode %s" % (mode,)
    ops = req.get("ops")
    if not isinstance(ops, list) or not ops:
        return "ops must be a non-empty array"
    have, counts, path = {}, {}, None
    for i, op in enumerate(ops):
        if not isinstance(op, list) or not op or not isinstance(op[0], str):
            return "op %d is not [name, ...args]" % i
        spec = OPS.get(op[0])
        if spec is None:
            return {"code": "OP_NOT_ALLOWED", "message": "op %d '%s' is not whitelisted" % (i, op[0])}
        args, smode = spec
        if smode != mode:
            return "op %d %s is not allowed in %s mode" % (i, op[0], mode)
        if len(op) - 1 != len(args):
            return "op %d %s takes %d args" % (i, op[0], len(args))
        counts[op[0]] = counts.get(op[0], 0) + 1
        if counts[op[0]] > 1:
            return "op %s at most once" % op[0]
        for a, k in enumerate(args):
            v = op[a + 1]
            bad = ((k == "str" and (not isinstance(v, str) or not v)) or
                   (k == "num" and not _is_num(v)) or
                   (k == "path" and (not isinstance(v, str) or not v.startswith("/"))) or
                   (k == "pos" and not (v == "playhead" or _is_num(v))) or
                   (k == "obj" and not isinstance(v, dict)) or
                   (k.startswith("ref:") and v != k[4:]))
            if bad:
                return "op %d %s arg %d must be %s" % (i, op[0], a + 1, "an absolute path" if k == "path" else k)
            if k.startswith("ref:") and not have.get(v):
                return "op %d uses %s before it exists" % (i, v)
        if op[0] == "find_arrangement_clip_by_path":
            if i != 0:
                return "find_arrangement_clip_by_path must be the first op"
            path = op[1]
        if op[0] == "create_arrangement_clip" and path is not None and op[3] != path:
            return "create_arrangement_clip path differs from find_arrangement_clip_by_path"
        if op[0] in ("create_audio_track", "reuse_track"):
            if have.get("$track"):
                return "one of create_audio_track / reuse_track"
            have["$track"] = True
        if op[0] == "create_arrangement_clip":
            have["$clip"] = True
        if op[0] == "readback" and i != len(ops) - 1:
            return "readback must be the last op"
    if mode == "insert" and counts.get("create_arrangement_clip") and not counts.get("set_unwarped"):
        return "create_arrangement_clip needs set_unwarped"
    return None


# ---------------------------------------------------------------- paths (lom.js samePath)
def _nfc(p):
    return unicodedata.normalize("NFC", str(p))


def _drop_key(p):
    parts = str(p).split("/")
    d = parts[-2] if len(parts) >= 2 else ""
    ok = 8 <= len(d) <= 64 and d[0].isascii() and d[0].isalnum() and all(c.isascii() and (c.isalnum() or c == "-") for c in d)
    return d if ok else None


def same_path(a, b):
    if a is None or b is None:
        return False
    if _nfc(a) == _nfc(b):
        return True
    ka = _drop_key(a)
    return ka is not None and ka == _drop_key(b) and str(a).lower().endswith(".wav") and str(b).lower().endswith(".wav")


# ---------------------------------------------------------------- object ids
class Ids(object):
    """Stable numbers for Live objects. Live's Python wrappers carry _live_ptr (the same for every wrapper of
    one object); the fake has none, so fall back to a registry. Ids are what Node sees (track_id, clip_id)."""

    def __init__(self):
        self._by_key = {}
        self._next = 1

    def of(self, obj):
        if obj is None:
            return 0
        ptr = getattr(obj, "_live_ptr", None)
        key = ("p", ptr) if ptr is not None else ("o", id(obj))
        n = self._by_key.get(key)
        if n is None:
            n = self._next
            self._next += 1
            self._by_key[key] = n
        return n


class Exec(object):
    def __init__(self, req, done):
        self.req = req
        self.id = req.get("id") if isinstance(req, dict) and isinstance(req.get("id"), str) else ""
        self.mode = "status" if isinstance(req, dict) and req.get("mode") == "status" else "insert"
        self.ops = req.get("ops") if isinstance(req, dict) and isinstance(req.get("ops"), list) else []
        self.done = done
        self.i = 0
        self.t0 = now_ms()
        self.track = None
        self.track_id = 0
        self.track_owned = False
        self.clip = None
        self.clip_id = 0
        self.clip_owned = False
        self.file_path = None
        self.start_beat = None
        self.unwarp_set = False
        self.unwarp_tries = 0
        self.before = None
        self.status = None
        self.error = None
        self.song = None
        self.rb = None
        self.flagged = False
        self.flagged_from = None
        self.reused = None
        self.reuse_from = None
        self.scan_ms = None


class Executor(object):
    """song: Live.Song.Song (or a fake), or a function returning it. app_view: Live.Application.get_application().view, or None.
    later(ms, fn): run fn on Live's main thread after about ms (the surface uses schedule_message).
    undo: wrap each synchronous run of ops in Song.begin_undo_step/end_undo_step when Live has them."""

    def __init__(self, song, app_view=None, later=None, log=lambda s: None, clock=now_ms, undo=True):
        self._song_src = song   # the Song, or a function returning the current one (a new set is a new Song)
        self.app_view = app_view
        self.later = later or (lambda ms, fn: fn())
        self.log = log
        self.clock = clock
        self.undo = undo
        self.ids = Ids()
        self.queue = []
        self.busy = False
        self.aborted = {}

    @property
    def song(self):
        return self._song_src() if callable(self._song_src) else self._song_src

    # ------------------------------------------------------------ public
    def submit(self, req, done):
        self.queue.append((req, done))
        if not self.busy:
            self._drain()

    def abort(self, rid):
        self.aborted[str(rid)] = self.clock()
        self._prune_aborted()

    # ------------------------------------------------------------ queue
    def _drain(self):
        if not self.queue:
            self.busy = False
            return
        self.busy = True
        req, done = self.queue.pop(0)
        self.later(0, lambda: self._run_job(req, done))

    def _run_job(self, req, done):
        answered = [False]

        def answer(res):
            if answered[0]:
                return
            answered[0] = True
            if isinstance(req, dict) and isinstance(req.get("id"), str):
                self.aborted.pop(req["id"], None)
            self._prune_aborted()
            try:
                done(res)
            except Exception as e:  # noqa: BLE001
                self.log("result handler threw: %s" % e)
            self._drain()

        try:
            self._run_request(req, answer)
        except Exception as e:  # noqa: BLE001
            self.log("request %s threw: %s" % (req.get("id") if isinstance(req, dict) else None, e))
            answer({"id": req.get("id", "") if isinstance(req, dict) and isinstance(req.get("id"), str) else "",
                    "status": "error", "engine": ENGINE, "version": VERSION, "timing_ms": 0,
                    "error": {"code": "EXEC_CRASHED", "message": str(e)}})

    def _prune_aborted(self):
        t = self.clock()
        for k in list(self.aborted):
            if not (t - self.aborted[k] <= ABORT_TTL_MS):
                del self.aborted[k]
        if len(self.aborted) > ABORT_MAX:
            for k in sorted(self.aborted, key=lambda k: self.aborted[k])[:len(self.aborted) - ABORT_MAX]:
                del self.aborted[k]

    def _run_request(self, req, done):
        ex = Exec(req, done)
        ex.t0 = self.clock()
        err = validate(req)
        if err:
            ex.status = "error"
            ex.error = {"code": "INVALID_OPS", "message": err} if isinstance(err, str) else err
            self._finish(ex)
            return
        self._pump(ex)

    # ------------------------------------------------------------ Live access
    def _tracks(self):
        return list(self.song.tracks)

    def _track_ids(self):
        return [self.ids.of(t) for t in self._tracks()]

    def _track_by_id(self, tid):
        for i, t in enumerate(self._tracks()):
            if self.ids.of(t) == tid:
                return i, t
        return -1, None

    def _arranger_visible(self):
        try:
            return bool(self.app_view.is_view_visible("Arranger")) if self.app_view is not None else None
        except Exception:  # noqa: BLE001
            return None

    def song_status(self):
        s = self.song

        def g(name):
            try:
                return _finite(getattr(s, name))
            except Exception:  # noqa: BLE001
                return None
        rm = g("record_mode")
        n = None
        try:
            n = len(s.tracks)
        except Exception:  # noqa: BLE001
            pass
        return {"tempo": g("tempo"), "sig": [g("signature_numerator"), g("signature_denominator")],
                "playing": g("is_playing") == 1, "song_beats": g("current_song_time"),
                "record_mode": None if rm is None else int(rm), "tracks": n, "arranger_visible": self._arranger_visible()}

    def _arr_clips(self, track):
        return list(track.arrangement_clips)

    def _snapshot(self, except_id):
        out = []
        for t in self._tracks():
            tid = self.ids.of(t)
            if tid == except_id:
                continue
            try:
                arr = ",".join(str(self.ids.of(c)) for c in self._arr_clips(t))
            except Exception:  # noqa: BLE001  group / return tracks have no arrangement clips
                arr = "-"
            out.append("%d:%s" % (tid, arr))
        return "|".join(out)

    def _find_clip_by_path(self, path):
        tracks = self._tracks()
        for t in range(len(tracks) - 1, -1, -1):
            try:
                clips = self._arr_clips(tracks[t])
            except Exception:  # noqa: BLE001
                continue
            for c in clips:
                try:
                    fp = c.file_path if getattr(c, "is_audio_clip", True) else None
                except Exception:  # noqa: BLE001  MIDI clips have no file_path
                    fp = None
                if fp and same_path(fp, path):
                    return tracks[t], c
        return None

    # ------------------------------------------------------------ guard
    def _guard(self, ex, role, obj, kind, name, args):
        oid = self.ids.of(obj) if role != "song" else -1
        ok = False
        if kind == "call":
            if name == "create_audio_track":
                ok = role == "song" and obj == self.song and len(args) == 1 and args[0] == -1
            elif name == "create_audio_clip":
                ok = role == "track" and ex.track_owned and oid == ex.track_id and oid != 0
        elif kind == "set":
            if name in ("name", "color"):
                ok = role == "track" and ex.track_owned and oid == ex.track_id
            elif name in ("warping", "looping"):
                ok = role == "clip" and ex.clip_owned and oid == ex.clip_id
        if not ok:
            fail("GUARDRAIL", "refused %s %s on %s id %s" % (kind, name, role, oid))

    def _mut_call(self, ex, role, obj, name, args):
        self._guard(ex, role, obj, "call", name, args)
        self._begin_undo(ex)
        return getattr(obj, name)(*args)

    def _mut_set(self, ex, role, obj, name, v):
        self._guard(ex, role, obj, "set", name, [v])
        self._begin_undo(ex)
        setattr(obj, name, v)

    def _begin_undo(self, ex):
        if self.undo and not getattr(ex, "undo_open", False) and hasattr(self.song, "begin_undo_step"):
            try:
                self.song.begin_undo_step()
                ex.undo_open = True
            except Exception:  # noqa: BLE001
                pass

    def _end_undo(self, ex):
        if getattr(ex, "undo_open", False):
            ex.undo_open = False
            try:
                self.song.end_undo_step()
            except Exception:  # noqa: BLE001
                pass

    def _check_deadline(self, ex):
        if ex.id in self.aborted:
            del self.aborted[ex.id]
            fail("EXPIRED", "Node gave up on this request")
        x = ex.req.get("expires_at") if isinstance(ex.req, dict) else None
        if _is_num(x) and self.clock() > x:
            fail("EXPIRED", "past its deadline by %d ms" % (self.clock() - x))

    def _check_recording(self):
        st = self.song_status()
        if st["record_mode"] == 1 and st["playing"]:
            fail("RECORDING", "Live is recording in the Arrangement")

    # ------------------------------------------------------------ ops
    def _op_song_status(self, ex, op):
        ex.song = self.song_status()

    def _op_find_arrangement_clip_by_path(self, ex, op):
        t0 = self.clock()
        f = self._find_clip_by_path(op[1])
        ex.scan_ms = self.clock() - t0
        if f:
            ex.status = "duplicate"
            ex.track, ex.clip = f
            ex.track_id, ex.clip_id = self.ids.of(f[0]), self.ids.of(f[1])
            ex.file_path = op[1]
            ex.rb = self._read_clip(ex)
            return {"stop": True}

    def _op_create_audio_track(self, ex, op=None):
        self._check_deadline(ex)
        self._check_recording()
        before = self._track_ids()
        ex.before = self._snapshot(0)
        self._mut_call(ex, "song", self.song, "create_audio_track", [-1])
        fresh = [(t, self.ids.of(t)) for t in self._tracks() if self.ids.of(t) not in before]
        if len(fresh) != 1:
            fail("TRACK_CREATE_FAILED", "expected 1 new track, got %d" % len(fresh))
        ex.track, ex.track_id = fresh[0]
        ex.track_owned = True

    def _op_reuse_track(self, ex, op):
        idx, t = self._track_by_id(op[1])
        ok = False
        if t is not None:
            try:
                arr = self._arr_clips(t)
                sc = sum(1 for s in t.clip_slots if s.has_clip)
                color_ok = getattr(t, "color", None) == RED_RGB or getattr(t, "color_index", None) == RED_INDEX
                ok = t.name == TRACK_FAILED_NAME and not arr and sc == 0 and bool(t.has_audio_input) and color_ok
            except Exception:  # noqa: BLE001
                ok = False
        if not ok:
            ex.reused = False
            return self._op_create_audio_track(ex)
        self._check_deadline(ex)
        self._check_recording()
        ex.track, ex.track_id, ex.track_owned, ex.reused = t, op[1], True, True
        ex.reuse_from = {"track_id": op[1], "orig_name": op[2], "orig_color": op[3]}
        ex.before = self._snapshot(op[1])
        self._mut_set(ex, "track", t, "name", op[2])
        self._mut_set(ex, "track", t, "color", int(op[3]))

    def _op_set_track_name(self, ex, op):
        self._check_deadline(ex)
        self._mut_set(ex, "track", ex.track, "name", op[2])

    def _op_create_arrangement_clip(self, ex, op):
        self._check_deadline(ex)
        idx, tr = self._track_by_id(ex.track_id)
        if tr is None:
            fail("CLIP_CREATE_FAILED", "our new track vanished")
        beats = _finite(self.song.current_song_time) if op[2] == "playhead" else _finite(op[2])
        if beats is None:
            beats = 0.0
        beats = max(0.0, min(float(MAX_BEATS), beats))
        before = [self.ids.of(c) for c in self._arr_clips(tr)]
        err = None
        try:
            self._mut_call(ex, "track", tr, "create_audio_clip", [op[3], beats])
        except LomError:
            raise
        except Exception as e:  # noqa: BLE001  Live raises RuntimeError for a file it cannot read
            err = str(e) or e.__class__.__name__
        fresh = [c for c in self._arr_clips(tr) if self.ids.of(c) not in before]
        if len(fresh) != 1:
            fail("CLIP_CREATE_FAILED", err or ("expected 1 new arrangement clip, got %d" % len(fresh)))
        ex.clip, ex.clip_id, ex.clip_owned = fresh[0], self.ids.of(fresh[0]), True
        ex.file_path, ex.start_beat = op[3], beats

    def _op_set_unwarped(self, ex, op):
        c = ex.clip
        if not ex.unwarp_set:
            self._check_deadline(ex)
            self._mut_set(ex, "clip", c, "warping", False)
            self._mut_set(ex, "clip", c, "looping", False)
            ex.unwarp_set = True
        if not c.warping and not c.looping:
            return None
        ex.unwarp_tries += 1
        if ex.unwarp_tries > UNWARP_RETRIES:
            fail("WARP_STUCK", "warping %d looping %d after %d ms" % (int(c.warping), int(c.looping), UNWARP_RETRIES * UNWARP_RETRY_MS))
        if ex.unwarp_tries in (1, 5):
            self._mut_set(ex, "clip", c, "warping", False)
            self._mut_set(ex, "clip", c, "looping", False)
        return {"wait_ms": UNWARP_RETRY_MS}

    def _op_readback(self, ex, op):
        ex.rb = rb = self._read_clip(ex)
        if ex.before is not None:
            rb["others_unchanged"] = self._snapshot(ex.track_id) == ex.before
            if not rb["others_unchanged"]:
                fail("TRACKS_CHANGED", "a track this request did not create changed")
        if ex.file_path is not None and not same_path(rb["file_path"], ex.file_path):
            fail("READBACK_MISMATCH", "file_path %s" % rb["file_path"])
        if ex.start_beat is not None and (rb["start_beat"] is None or abs(rb["start_beat"] - ex.start_beat) > TOL_BEAT):
            fail("READBACK_MISMATCH", "clip at %s beats, asked %s" % (rb["start_beat"], ex.start_beat))

    def _read_clip(self, ex):
        idx, t = self._track_by_id(ex.track_id)
        rb = {"track_index": idx, "track_id": ex.track_id, "track_name": t.name if t is not None else None,
              "clip_id": ex.clip_id, "start_beat": None, "end_beat": None, "warping": None, "looping": None,
              "file_path": None, "arranger_visible": None, "others_unchanged": None}
        c = ex.clip
        if c is not None:
            for key, attr in (("start_beat", "start_time"), ("end_beat", "end_time")):
                try:
                    rb[key] = _finite(getattr(c, attr))
                except Exception:  # noqa: BLE001
                    pass
            for key in ("warping", "looping"):
                try:
                    rb[key] = int(bool(getattr(c, key)))
                except Exception:  # noqa: BLE001
                    pass
            try:
                rb["file_path"] = str(c.file_path)
            except Exception:  # noqa: BLE001
                pass
        rb["arranger_visible"] = self._arranger_visible()
        return rb

    def _mark_failed(self, ex):
        if not ex.track_owned or ex.clip_owned:
            return
        try:
            t = ex.track
            orig, col = t.name, getattr(t, "color", 0)
            if orig != TRACK_FAILED_NAME:
                ex.flagged_from = {"track_id": ex.track_id, "orig_name": orig, "orig_color": col}
            elif ex.reuse_from:
                ex.flagged_from = ex.reuse_from
            self._mut_set(ex, "track", t, "name", TRACK_FAILED_NAME)
            self._mut_set(ex, "track", t, "color", RED_RGB)
            ex.flagged = True
        except Exception as e:  # noqa: BLE001
            self.log("markFailed: %s" % e)

    # ------------------------------------------------------------ pump
    def _pump(self, ex):
        try:
            while ex.i < len(ex.ops):
                op = ex.ops[ex.i]
                try:
                    r = getattr(self, "_op_" + op[0])(ex, op)
                    if r and r.get("stop"):
                        break
                    if r and r.get("wait_ms"):
                        self._end_undo(ex)
                        self.later(r["wait_ms"], lambda: self._pump(ex))
                        return
                except Exception as e:  # noqa: BLE001
                    ex.error = {"code": e.code if isinstance(e, LomError) else "OP_FAILED",
                                "message": e.message if isinstance(e, LomError) else str(e), "op": op[0]}
                    ex.status = "error"
                    self._mark_failed(ex)
                    if ex.track_owned or ex.clip_id:
                        try:
                            ex.rb = self._read_clip(ex)
                        except Exception:  # noqa: BLE001
                            pass
                    if ex.rb and ex.before is not None:
                        try:
                            ex.rb["others_unchanged"] = self._snapshot(ex.track_id) == ex.before
                        except Exception:  # noqa: BLE001
                            pass
                    break
                ex.i += 1
        finally:
            self._end_undo(ex)
        self._finish(ex)

    def _finish(self, ex):
        if not ex.status:
            ex.status = "ok"
        res = {"id": ex.id, "status": ex.status, "engine": ENGINE, "version": VERSION, "timing_ms": self.clock() - ex.t0}
        if ex.error:
            res["error"] = ex.error
        if not ex.song:
            try:
                ex.song = self.song_status()
            except Exception:  # noqa: BLE001
                pass
        if ex.song:
            res["song"] = ex.song
        if ex.rb:
            res["readback"] = ex.rb
        if ex.flagged:
            res["flagged_track"] = TRACK_FAILED_NAME
            if ex.flagged_from:
                res["flagged"] = ex.flagged_from
        if ex.reused is not None:
            res["reused_track"] = ex.reused
        if ex.scan_ms is not None:
            res["scan_ms"] = ex.scan_ms
        ex.done(res)
