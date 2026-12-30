"""The Live-facing part: a _Framework ControlSurface with no MIDI controls. Its only job is to call Core.tick()
on Live's main thread (update_display, about every 100 ms) and to start and stop the Node engine."""

import os

import Live  # noqa: F401  (provided by Live)
import _Framework
from _Framework.ControlSurface import ControlSurface

from .core import Core
from .engine import EngineLink, app_resources_from, find_node, read_override

HERE = os.path.dirname(os.path.abspath(__file__))
ENTRY = os.path.join(HERE, "engine", "surface_main.mjs")


def _support_dir():
    return os.path.join(os.path.expanduser("~"), "Library", "Application Support", "CrateCapture")


class CrateCaptureSurface(ControlSurface):
    def __init__(self, c_instance):
        ControlSurface.__init__(self, c_instance)
        self._core = None
        log = lambda s: self.log_message("CrateCapture: " + s)  # noqa: E731  -> Live's Log.txt
        node = find_node(app_resources_from(_Framework.__file__), read_override(os.path.join(_support_dir(), "surface.json")))
        if node is None:
            self.show_message("Crate Capture: Live's bundled Node was not found (see docs/control-surface.md)")
            log("bundled node not found")
            return
        if not os.path.isfile(ENTRY):
            self.show_message("Crate Capture: engine/ is missing. Run `make surface` and copy the folder again.")
            log("engine entry missing")
            return
        app_view = Live.Application.get_application().view
        self._core = Core(self.song, app_view, lambda on_msg: EngineLink(node, ENTRY, on_msg, log=log), log=log,
                          show=self.show_message)
        log("node %s" % node)
        self._core.start()

    def update_display(self):
        ControlSurface.update_display(self)
        if self._core is not None:
            self._core.tick()

    def disconnect(self):
        if self._core is not None:
            self._core.close()
            self._core = None
        ControlSurface.disconnect(self)
