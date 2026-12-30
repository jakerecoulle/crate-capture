"""The surface's brain without Live's framework: timers on the tick, the engine link, the executor, restarts.

CrateCaptureSurface (surface.py) calls tick() from update_display, which Live calls on its main thread about
every 100 ms. Everything else happens inside tick(), so every Live call is on the main thread and none runs
inside a Live notification.
"""

import time

from .executor import Executor

RESTART_DELAYS_MS = (1000, 5000, 15000, 60000)   # then give up until Live reloads the surface
HELLO_TIMEOUT_MS = 15000


class Core(object):
    def __init__(self, song, app_view, make_link, log=lambda s: None, show=lambda s: None, clock=None):
        """make_link(on_message) -> an EngineLink-like object (start/poll/send/stop/alive/exit_code/authed)."""
        self.clock = clock or (lambda: int(time.time() * 1000))
        self.log = log
        self.show = show
        self.timers = []
        self.seq = 0
        self.executor = Executor(song, app_view, later=self.later, log=log, clock=self.clock)
        self.make_link = make_link
        self.link = None
        self.restarts = 0
        self.started_at = 0
        self.next_start = 0
        self.given_up = False
        self.listening_port = None
        self.closed = False

    # ------------------------------------------------------------ timers (run on the tick)
    def later(self, ms, fn):
        self.seq += 1
        self.timers.append((self.clock() + max(0, ms), self.seq, fn))

    def _run_timers(self):
        now = self.clock()
        due = sorted([t for t in self.timers if t[0] <= now], key=lambda t: (t[0], t[1]))
        if not due:
            return
        self.timers = [t for t in self.timers if t[0] > now]
        for _, _, fn in due:
            try:
                fn()
            except Exception as e:  # noqa: BLE001
                self.log("timer threw: %s" % e)

    # ------------------------------------------------------------ engine
    def start(self):
        self._start_engine()

    def _start_engine(self):
        self.link = self.make_link(self.on_message)
        self.started_at = self.clock()
        self.listening_port = None
        try:
            self.link.start()
        except Exception as e:  # noqa: BLE001
            self.log("engine did not start: %s" % e)
            self.show("Crate Capture: couldn't start its engine (%s)" % e)
            self.link = None
            self.given_up = True

    def _engine_down(self, why):
        self.log("engine down: %s" % why)
        if self.link is not None:
            self.link.stop()
        self.link = None
        if self.restarts >= len(RESTART_DELAYS_MS):
            self.given_up = True
            self.show("Crate Capture stopped (%s). Re-select it in Settings > Link, Tempo & MIDI." % why)
            return
        self.next_start = self.clock() + RESTART_DELAYS_MS[self.restarts]
        self.restarts += 1

    def on_message(self, m):
        t = m.get("t")
        if t == "exec":
            req = m.get("req")
            self.executor.submit(req, lambda res: self.link is not None and self.link.send({"t": "result", "res": res}))
        elif t == "abort":
            self.executor.abort(m.get("id"))
        elif t == "listening":
            self.listening_port = m.get("port")
            self.restarts = 0
            self.show("Crate Capture ready on 127.0.0.1:%s" % self.listening_port)
        elif t == "error":
            self.log("engine error: %s %s" % (m.get("code"), m.get("message")))
            if m.get("code") == "PORT_IN_USE":
                # often our own previous engine still closing (a new set reloads the surface): retry with backoff
                self.show("Crate Capture: port in use. Remove the Crate Capture device from this set, or quit the other app.")
                self._engine_down("port in use")
            else:
                self.show("Crate Capture: %s" % m.get("message"))

    def tick(self):
        if self.closed:
            return
        if self.link is None:
            if not self.given_up and self.clock() >= self.next_start:
                self._start_engine()
        else:
            try:
                self.link.poll()
            except Exception as e:  # noqa: BLE001
                self.log("poll threw: %s" % e)
            if self.link is not None and not self.link.alive():
                self._engine_down("engine exited with %s" % self.link.exit_code())
            elif self.link is not None and not self.link.authed and self.clock() - self.started_at > HELLO_TIMEOUT_MS:
                self._engine_down("no hello within %d ms" % HELLO_TIMEOUT_MS)
        self._run_timers()

    def send_button(self, name):
        """'pair' or 'drop_in' (the device's two buttons)."""
        if self.link is not None:
            self.link.send({"t": name})

    def close(self):
        self.closed = True
        if self.link is not None:
            self.link.stop()
        self.link = None
