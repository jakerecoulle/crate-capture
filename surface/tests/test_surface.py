"""The Live-facing wrapper (surface.py, __init__.py) loads and wires up with stand-in `Live` and `_Framework`
modules: create_instance builds the surface, update_display ticks the core, disconnect stops the engine."""

import os
import sys
import tempfile
import types
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from tests.fake_live import FakeSong, FakeView  # noqa: E402


def install_fake_live(app_resources):
    live = types.ModuleType("Live")
    app = types.SimpleNamespace(view=FakeView())
    live.Application = types.SimpleNamespace(get_application=lambda: app)
    fw = types.ModuleType("_Framework")
    fw.__file__ = os.path.join(app_resources, "MIDI Remote Scripts", "_Framework", "__init__.pyc")
    cs_mod = types.ModuleType("_Framework.ControlSurface")

    class ControlSurface(object):
        def __init__(self, c_instance):
            self.c_instance = c_instance
            self.messages, self.logs, self.updates, self.disconnected = [], [], 0, False
            self._song = FakeSong()

        def song(self):
            return self._song

        def show_message(self, m):
            self.messages.append(m)

        def log_message(self, m):
            self.logs.append(m)

        def update_display(self):
            self.updates += 1

        def disconnect(self):
            self.disconnected = True
    cs_mod.ControlSurface = ControlSurface
    sys.modules.update({"Live": live, "_Framework": fw, "_Framework.ControlSurface": cs_mod})


class SurfaceTests(unittest.TestCase):
    def setUp(self):
        self.home = os.environ.get("HOME")
        os.environ["HOME"] = tempfile.mkdtemp()   # no surface.json override from the real home

    def tearDown(self):
        os.environ["HOME"] = self.home
        for m in ("Live", "_Framework", "_Framework.ControlSurface", "CrateCapture.surface"):
            sys.modules.pop(m, None)

    def test_no_bundled_node_shows_a_message_and_does_nothing(self):
        install_fake_live(tempfile.mkdtemp())
        import CrateCapture
        s = CrateCapture.create_instance(object())
        self.assertIsNone(s._core)
        self.assertIn("Node was not found", s.messages[-1])
        s.update_display()
        s.disconnect()
        self.assertTrue(s.disconnected)

    def test_starts_engine_with_bundled_node_ticks_and_stops(self):
        from CrateCapture import engine
        ar = tempfile.mkdtemp()
        node = os.path.join(ar, engine.NODE_REL)
        os.makedirs(os.path.dirname(node))
        open(node, "w").close()
        install_fake_live(ar)
        import CrateCapture.surface as surf
        started = []

        class Link(object):
            authed = True

            def __init__(self, n, entry, on_msg, log=None):
                started.append((n, entry))
                self.stopped = False

            def start(self):
                pass

            def poll(self):
                return 0

            def alive(self):
                return True

            def stop(self):
                self.stopped = True
        surf.EngineLink = Link
        surf.ENTRY = __file__   # any existing file
        s = surf.CrateCaptureSurface(object())
        self.assertEqual(started, [(node, __file__)])
        s.update_display()
        self.assertEqual(s.updates, 1)
        link = s._core.link
        s.disconnect()
        self.assertTrue(link.stopped)
        self.assertTrue(s.disconnected)


if __name__ == "__main__":
    unittest.main()
