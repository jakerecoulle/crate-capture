"""A small fake of the parts of Live's Python API the executor uses (Song, Track, Clip, the app view).

Behaviour copied from what Live does (docs/live-api-notes.md):
  * create_audio_track(-1) appends a track; create_audio_clip(path, beats) adds an arrangement clip at beats;
  * new clips come in warped (the Auto-Warp preference) and looping;
  * group tracks raise on arrangement_clips; MIDI clips have no file_path;
  * every change is recorded in `changes`, and begin/end_undo_step calls in `undo_log`.
"""

import unicodedata


class FakeClipSlot(object):
    def __init__(self, has_clip=False):
        self.has_clip = has_clip


class FakeClip(object):
    def __init__(self, live, path, start, length=8.0, audio=True):
        self._live = live
        self._path = path
        self.is_audio_clip = audio
        self.start_time = float(start)
        self.end_time = float(start) + length
        self._warping = bool(live.auto_warp)
        self._looping = True

    @property
    def file_path(self):
        if not self.is_audio_clip:
            raise RuntimeError("MIDI clips have no file_path")
        return unicodedata.normalize("NFD", self._path) if self._live.nfd_paths else self._path

    @property
    def warping(self):
        return self._warping

    @warping.setter
    def warping(self, v):
        self._live.changes.append(("clip.warping", v))
        if not self._live.warp_stuck:
            self._warping = bool(v)

    @property
    def looping(self):
        return self._looping

    @looping.setter
    def looping(self, v):
        self._live.changes.append(("clip.looping", v))
        if self._live.late_unwarp > 0:
            self._live.late_unwarp -= 1   # Live takes the first set late
            return
        self._looping = bool(v)


class FakeTrack(object):
    def __init__(self, live, name, group=False, slots=8, audio_in=True):
        self._live = live
        self._name = name
        self._color = 0x1D9BF0
        self.group = group
        self.has_audio_input = audio_in
        self.clip_slots = [FakeClipSlot() for _ in range(slots)]
        self._arr = []

    @property
    def name(self):
        return self._name

    @name.setter
    def name(self, v):
        self._live.changes.append(("track.name", v))
        self._name = v

    @property
    def color(self):
        return self._color

    @color.setter
    def color(self, v):
        self._live.changes.append(("track.color", v))
        self._color = v

    @property
    def color_index(self):
        return 14 if self._color == 0xFF3636 else 3

    @property
    def arrangement_clips(self):
        if self.group:
            raise RuntimeError("group tracks have no arrangement clips")
        return tuple(self._arr)

    def create_audio_clip(self, path, position):
        self._live.changes.append(("track.create_audio_clip", path, position))
        if self._live.clip_fail:
            raise RuntimeError(self._live.clip_fail)
        land = position + self._live.clip_offset
        c = FakeClip(self._live, path, land)
        self._arr.append(c)
        return c


class FakeView(object):
    def __init__(self, arranger=True):
        self.arranger = arranger

    def is_view_visible(self, name):
        return self.arranger if name == "Arranger" else False


class FakeSong(object):
    def __init__(self, existing=2, **opts):
        self.auto_warp = opts.get("auto_warp", True)
        self.warp_stuck = opts.get("warp_stuck", False)
        self.late_unwarp = opts.get("late_unwarp", 0)
        self.clip_fail = opts.get("clip_fail", None)
        self.clip_offset = opts.get("clip_offset", 0.0)
        self.nfd_paths = opts.get("nfd_paths", False)
        self.track_create_fail = opts.get("track_create_fail", False)
        self.on_create_track = opts.get("on_create_track", None)
        self.changes = []
        self.undo_log = []
        self.tempo = 120.0
        self.signature_numerator = 4
        self.signature_denominator = 4
        self.is_playing = False
        self.current_song_time = 0.0
        self.record_mode = False
        self._tracks = [FakeTrack(self, "%d Audio" % (i + 1)) for i in range(existing)]

    @property
    def tracks(self):
        return tuple(self._tracks)

    def create_audio_track(self, index):
        self.changes.append(("song.create_audio_track", index))
        if self.track_create_fail:
            return None
        t = FakeTrack(self, "%d Audio" % (len(self._tracks) + 1))
        if index == -1:
            self._tracks.append(t)
        else:
            self._tracks.insert(index, t)
        if self.on_create_track:
            self.on_create_track(self)
        return t

    def begin_undo_step(self):
        self.undo_log.append("begin")

    def end_undo_step(self):
        self.undo_log.append("end")
