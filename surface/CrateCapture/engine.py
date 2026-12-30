"""The Node engine as a child process of the control surface, and the localhost line protocol to it (#181 spike).

Python listens on 127.0.0.1 (a free port), starts `<node> surface_main.mjs --surface <port>` with a one-time
token in the environment, and accepts exactly one connection whose first line is {t:"hello", token}. After that,
each line is one JSON message (see device/src/node/surface.mjs).

Nothing here blocks and nothing starts a thread: poll() is called from the surface's tick on Live's main thread,
reads what is waiting on the socket, and hands each message to on_message on that same thread.
"""

import errno
import json
import os
import secrets
import socket
import subprocess

NODE_REL = os.path.join("Max", "Max.app", "Contents", "Resources", "C74", "packages", "Node for Max",
                        "source", "bin", "osx", "node", "node")
MAX_LINE = 8 * 1024 * 1024
HELLO_POLLS = 50   # about 5 s of ticks


def app_resources_from(module_file):
    """Live's App-Resources folder from a module that Live loaded from 'MIDI Remote Scripts/<pkg>/...'.
    (`_Framework.__file__` is .../Contents/App-Resources/MIDI Remote Scripts/_Framework/__init__.pyc.)"""
    d = os.path.dirname(os.path.abspath(module_file))
    for _ in range(4):
        if os.path.basename(d) == "MIDI Remote Scripts":
            return os.path.dirname(d)
        d = os.path.dirname(d)
    return None


def find_node(app_resources, override=None, exists=os.path.isfile):
    """Live's bundled Node (Node for Max), found from the running app at run time; an override path wins."""
    cands = []
    if override:
        cands.append(override)
    if app_resources:
        cands.append(os.path.join(app_resources, NODE_REL))
    for c in cands:
        if exists(c):
            return c
    return None


def read_override(config_path):
    """Optional {"node_path": "..."} in the CrateCapture support folder's surface.json."""
    try:
        with open(config_path, "r") as f:
            v = json.load(f).get("node_path")
        return v if isinstance(v, str) and v else None
    except Exception:  # noqa: BLE001
        return None


class EngineLink(object):
    """One engine child and its socket. on_message(dict) gets every message after the hello."""

    def __init__(self, node, entry, on_message, log=lambda s: None, extra_args=(), popen=subprocess.Popen, env=None, listen_port=0):
        self.node = node
        self.entry = entry
        self.on_message = on_message
        self.log = log
        self.extra_args = list(extra_args)
        self.popen = popen
        self.base_env = dict(os.environ if env is None else env)
        self.token = None
        self.server = None
        self.conn = None
        self.proc = None
        self.buf = b""
        self.authed = False
        self.port = None
        self.listen_port = listen_port   # 0 = any free port; tests pin one in 47893-47911
        self.unauthed_polls = 0

    # ------------------------------------------------------------ lifecycle
    def start(self):
        self.token = secrets.token_hex(16)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("127.0.0.1", self.listen_port))
        s.listen(1)
        s.setblocking(False)
        self.server, self.port = s, s.getsockname()[1]
        env = dict(self.base_env)
        env["CRATE_SURFACE_TOKEN"] = self.token
        args = [self.node, self.entry, "--surface", str(self.port)] + self.extra_args
        self.proc = self.popen(args, cwd=os.path.dirname(self.entry), env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
        self.log("engine started (pid %s), waiting on 127.0.0.1:%d" % (getattr(self.proc, "pid", "?"), self.port))

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def exit_code(self):
        return None if self.proc is None else self.proc.poll()

    def stop(self):
        for s in (self.conn, self.server):
            try:
                if s is not None:
                    s.close()
            except Exception:  # noqa: BLE001
                pass
        self.conn = self.server = None
        self.authed = False
        p, self.proc = self.proc, None
        if p is not None and p.poll() is None:
            try:
                p.terminate()   # the engine also exits by itself when the socket closes
            except Exception:  # noqa: BLE001
                pass

    # ------------------------------------------------------------ io
    def send(self, msg):
        if self.conn is None or not self.authed:
            return False
        data = (json.dumps(msg, separators=(",", ":")) + "\n").encode("utf-8")
        try:
            self.conn.setblocking(True)   # results are small; a short blocking write keeps ordering simple
            self.conn.settimeout(2.0)
            self.conn.sendall(data)
            return True
        except Exception as e:  # noqa: BLE001
            self.log("send failed: %s" % e)
            self._drop_conn()
            return False
        finally:
            if self.conn is not None:
                self.conn.setblocking(False)

    def poll(self):
        """Accept the engine's connection and read every waiting line. Returns the number of messages handled."""
        if self.server is None:
            return 0
        if self.conn is None:
            try:
                c, addr = self.server.accept()
            except (BlockingIOError, InterruptedError):
                return 0
            except socket.error as e:
                if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    return 0
                raise
            if addr[0] != "127.0.0.1":
                c.close()
                return 0
            c.setblocking(False)
            self.conn, self.buf, self.authed, self.unauthed_polls = c, b"", False, 0
        if not self.authed:
            self.unauthed_polls += 1
            if self.unauthed_polls > HELLO_POLLS:   # a local process that connects and says nothing must not
                self.log("no hello in time; dropping the connection")   # block the engine's own connection
                self._drop_conn()
                return 0
        n = 0
        while self.conn is not None:
            try:
                chunk = self.conn.recv(65536)
            except (BlockingIOError, InterruptedError):
                break
            except socket.error as e:
                if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    break
                self._drop_conn()
                break
            if not chunk:
                self._drop_conn()
                break
            self.buf += chunk
            if len(self.buf) > MAX_LINE and b"\n" not in self.buf:
                self.log("line too long; dropping the connection")
                self._drop_conn()
                break
            while self.conn is not None and b"\n" in self.buf:
                line, self.buf = self.buf.split(b"\n", 1)
                if line.strip():
                    n += self._handle_line(line)
        return n

    def _handle_line(self, line):
        try:
            m = json.loads(line.decode("utf-8"))
        except Exception:  # noqa: BLE001
            self.log("bad line from engine")
            return 0
        if not isinstance(m, dict):
            return 0
        if not self.authed:
            if m.get("t") == "hello" and isinstance(m.get("token"), str) and secrets.compare_digest(m["token"], self.token):
                self.authed = True
                self.log("engine connected: node %s, engine %s" % (m.get("node"), m.get("version")))
                return 1
            self.log("refused a connection without the engine's token")
            self._drop_conn()
            return 0
        try:
            self.on_message(m)
        except Exception as e:  # noqa: BLE001
            self.log("message handler threw: %s" % e)
        return 1

    def _drop_conn(self):
        try:
            if self.conn is not None:
                self.conn.close()
        except Exception:  # noqa: BLE001
            pass
        self.conn, self.authed, self.buf = None, False, b""
