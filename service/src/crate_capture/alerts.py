"""Alert channel (R1, F13): macOS notifications through ``osascript``, coalesced.

Contract (unchanged from the F6 stub): ``notify(capture_id=, level=, reasons=, title=) -> bool``.
``True`` means the user was alerted, or will be by a pending summary that covers this capture, or nothing
needed alerting (green). ``False`` means the alert did NOT reach the user; the caller
(``AppContext.raise_alert``) then records ``ALERT_FAILED``.
This module never records ``ALERT_FAILED`` for an immediate send itself (no double count).

Rules (wave-3 rulings A1-A8):

- green: no notification. Unknown level: treated as red (fail loud) with a WARNING.
- red: always sent at once, never merged into a summary (A7).
- yellow: sent at once if the global 10 s window is free; otherwise it joins a pending summary that a timer
  sends when the window ends ("3 captures need review"). Nothing is dropped.
- A summary that fails has no caller to return ``False`` to: it logs an ERROR naming every covered capture,
  sets ``status()["ok"]`` false and, when a failure sink is set, records ``ALERT_FAILED`` for each capture.
- ``shutdown()`` flushes a pending summary at once (A3). A summary lost to ``kill -9`` is accepted (A2): the
  device list, the badge and the clip color still flag the capture.
- Not macOS: ``notify`` returns ``False`` and logs a WARNING (A8). No sound (A4).

Injection (R1-6): the AppleScript source is a constant; user text reaches it only as ``argv`` items after
``--``. No shell, no stdin, 5 s timeout (A1).
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field

from .logging import get_logger

log = get_logger("alerts")

IMPLEMENTED = sys.platform == "darwin"

Runner = Callable[[list[str], float], tuple[int, str]]
"""``runner(argv, timeout) -> (returncode, stderr)``; may raise ``OSError`` or ``TimeoutExpired``."""
FailureSink = Callable[[str, str, "str | None"], None]
"""``sink(code, message, capture_id)``, e.g. ``AppContext.record_error``."""
Schedule = Callable[[float, Callable[[], None]], Callable[[], None]]
"""``schedule(delay_s, fn) -> cancel``."""

WINDOW_S = 10.0
TIMEOUT_S = 5.0
RED_BURST = 5  # N2 ruling: capture reds sent at once per 60 s before they merge
RED_BURST_WINDOW_S = 60.0
SYSTEM_DEDUP_S = 60.0
OSASCRIPT = "/usr/bin/osascript"
APP = "Crate Capture"
SCRIPT = (
    "on run argv\n"
    "display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)\n"
    "end run"
)
SUBTITLE_MAX = 120
BODY_MAX = 200
WHERE = " · Open the Crate Capture device."
FALLBACK_TITLE = "Capture needs review"
# stderr text that means "exit 0 but the OS refused to show it" (N16). Lower case.
_SUPPRESSED = ("not allowed", "not authorized", "not permitted", "(-1743)")
_CTRL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]")
_TN_RISKY = frozenset("-({\"<'")
_ENV_KEEP = ("PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "__CF_USER_TEXT_ENCODING")


def _subprocess_runner(argv: list[str], timeout: float) -> tuple[int, str]:
    """Default runner: argument list, no shell, no stdin, minimal env. On timeout ``subprocess.run`` kills and
    reaps the child before raising ``TimeoutExpired``."""
    env = {k: os.environ[k] for k in _ENV_KEEP if k in os.environ}
    env.setdefault("LANG", "en_US.UTF-8")
    p = subprocess.run(  # noqa: S603 (argument list, constant executable)
        argv,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
        env=env,
    )
    return p.returncode, (p.stderr or "")[-2000:]


def _thread_timer(delay: float, fn: Callable[[], None]) -> Callable[[], None]:
    t = threading.Timer(max(0.0, delay), fn)
    t.daemon = True
    t.name = "alerts-summary"
    t.start()
    return t.cancel


def clean(text: object, limit: int) -> str:
    """One line of plain text: control and bidi-override characters become spaces, runs of space collapse."""
    s = "" if text is None else str(text)
    s = " ".join(_CTRL.sub(" ", s).split())
    return s if len(s) <= limit else s[: limit - 1] + "…"


def _meaning(code: str) -> str:
    from .scoring.rules import REASONS  # lazy: keep this module's import light

    r = REASONS.get(code)
    return r.meaning if r is not None else code


@dataclass(frozen=True)
class Message:
    title: str
    subtitle: str
    body: str

    def osascript_argv(self) -> list[str]:
        return [OSASCRIPT, "-e", SCRIPT, "--", self.title, self.subtitle, self.body]

    def terminal_notifier_argv(self, exe: str) -> list[str]:
        """terminal-notifier reads options through NSUserDefaults: no ``--`` terminator, and values are parsed
        as property lists. A value that could read as an option or a plist gets a zero-width space first."""
        return [
            exe,
            "-title",
            _tn_value(self.title),
            "-subtitle",
            _tn_value(self.subtitle),
            "-message",
            _tn_value(self.body),
        ]


def _tn_value(v: str) -> str:
    return "\u200b" + v if v[:1] in _TN_RISKY else v


def capture_message(level: str, title: str | None, reasons: list[str] | None) -> Message:
    clip = clean(title, SUBTITLE_MAX) or FALLBACK_TITLE
    codes = [c for c in (clean(r, 60) for r in (reasons or [])) if c]
    if codes:
        head = clean(_meaning(codes[0]), BODY_MAX)
        if len(codes) > 1:
            head += f" (+{len(codes) - 1} more)"
    else:
        head = "Needs review"
    head = clean(head, BODY_MAX - len(WHERE))
    heading = f"{APP}: capture is RED" if level == "red" else f"{APP}: needs review"
    return Message(heading, clip, head + WHERE)


def summary_message(titles: list[str]) -> Message:
    n = len(titles)
    names = "; ".join(clean(t, 40) or FALLBACK_TITLE for t in titles[:3])
    if n > 3:
        names += f"; +{n - 3} more"
    return Message(
        f"{APP}: needs review", f"{n} captures need review", clean(names, BODY_MAX - len(WHERE)) + WHERE
    )


def red_summary_message(titles: list[str]) -> Message:
    n = len(titles)
    names = "; ".join(clean(t, 40) or FALLBACK_TITLE for t in titles[:3])
    if n > 3:
        names += f"; +{n - 3} more"
    return Message(
        f"{APP}: capture is RED", f"{n} more red captures", clean(names, BODY_MAX - len(WHERE)) + WHERE
    )


TEST_MESSAGE = Message(f"{APP}: test", "Test notification", "If you can read this, capture alerts work.")


@dataclass
class _Pending:
    capture_id: str
    title: str
    reasons: list[str]


@dataclass
class _Queue:
    """Captures waiting for one banner. ``due`` is a hard deadline, fixed when the first item arrives (S1)."""

    items: list[_Pending] = field(default_factory=list)
    due: float | None = None
    cancel: Callable[[], None] | None = None


class Notifier:
    """All state of the channel. One module-level instance; tests build their own with fakes."""

    def __init__(
        self,
        runner: Runner | None = None,
        *,
        clock: Callable[[], float] = time.monotonic,
        wall: Callable[[], float] = time.time,
        platform: str | None = None,
        schedule: Schedule | None = None,
        which: Callable[[str], str | None] = shutil.which,
        window_s: float = WINDOW_S,
        timeout_s: float = TIMEOUT_S,
        red_burst: int = RED_BURST,
        red_burst_window_s: float = RED_BURST_WINDOW_S,
        system_dedup_s: float = SYSTEM_DEDUP_S,
    ):
        self.runner: Runner = runner or _subprocess_runner
        self.sink: FailureSink | None = None
        self.clock, self.wall, self.which = clock, wall, which
        self.platform = platform or sys.platform
        self.schedule: Schedule = schedule or _thread_timer
        self.window_s, self.timeout_s = window_s, timeout_s
        self.red_burst, self.red_burst_window_s = red_burst, red_burst_window_s
        self.system_dedup_s = system_dedup_s
        self._lock = threading.Lock()
        self._last_yellow: float | None = (
            None  # last yellow banner (immediate or summary); reds never touch it
        )
        self._red_times: deque[float] = deque()  # immediate capture reds in the last red_burst_window_s
        self._system_sent: dict[str, float] = {}  # system red code -> time of its last banner
        self._q: dict[str, _Queue] = {"yellow": _Queue(), "red": _Queue()}
        self._inflight = 0  # banners being sent by a timer thread (S2)
        self._idle = threading.Condition(self._lock)
        self._ok = True
        self._last_failure_at: float | None = None
        self._warned_platform = False
        self._last_error_log: float | None = None
        self._quiet_failures = 0
        self.sent = 0  # notifications shown (runner success), for tests and the bench

    @property
    def darwin(self) -> bool:
        return self.platform == "darwin"

    # -- public ------------------------------------------------------------------------------------------
    def notify(self, *, capture_id: str, level: str, reasons: list[str], title: str) -> bool:
        if level == "green":
            return True
        if level not in ("yellow", "red"):
            log.warning(
                "unknown alert level, alerting as red", extra={"capture_id": capture_id, "level": level}
            )
            level = "red"
        if not capture_id:  # no capture: a system red, de-duplicated by code
            code = next((c for c in (clean(r, 60) for r in (reasons or [])) if c), "SYSTEM")
            return self.notify_system(code, title)
        if not self._platform_ok(capture_id):
            return False
        item = _Pending(capture_id, title, list(reasons or []))
        with self._lock:
            now = self.clock()
            if level == "yellow":
                q = self._q["yellow"]
                busy = self._last_yellow is not None and now - self._last_yellow < self.window_s
                if q.items or busy:
                    base = self._last_yellow if self._last_yellow is not None else now
                    return self._enqueue_locked("yellow", item, now, base + self.window_s)
                self._last_yellow = now  # reserve the window before sending, so concurrent yellows coalesce
            else:
                q = self._q["red"]
                while self._red_times and now - self._red_times[0] >= self.red_burst_window_s:
                    self._red_times.popleft()
                if q.items or len(self._red_times) >= self.red_burst:
                    # N2 ruling: the 6th+ red in 60 s joins one "N more red captures" banner after 10 s
                    return self._enqueue_locked("red", item, now, now + self.window_s)
                self._red_times.append(now)
        return self._deliver(capture_message(level, title, reasons), [capture_id], deferred=False)

    def notify_system(self, code: str, message: str = "") -> bool:
        """A system red (e.g. ``SERVICE_UNREACHABLE``): sent at once; the same code again within 60 s is a
        duplicate (``True``, already announced). A failed send does not count, so the next one retries."""
        code = clean(code, 60) or "SYSTEM"
        if not self._platform_ok(None):
            return False
        with self._lock:
            now = self.clock()
            last = self._system_sent.get(code)
            if last is not None and now - last < self.system_dedup_s:
                log.debug("duplicate system alert suppressed", extra={"code": code})
                return True
            self._system_sent[code] = now  # reserve, so concurrent duplicates collapse
        body = clean(message, BODY_MAX) or clean(_meaning(code), BODY_MAX)
        ok = self._deliver(Message(f"{APP}: service problem", code, body), [], deferred=False)
        if not ok:
            with self._lock:
                if self._system_sent.get(code) == now:
                    del self._system_sent[code]
        return ok

    def send_test(self) -> bool:
        """A6: one immediate test banner, outside the coalescing window."""
        if not self._platform_ok(None):
            return False
        return self._deliver(TEST_MESSAGE, [], deferred=False)

    def status(self) -> dict:
        from .store.captures import iso

        with self._lock:
            return {"ok": self.darwin and self._ok, "last_failure_at": iso(self._last_failure_at)}

    def pending_count(self, level: str | None = None) -> int:
        with self._lock:
            qs = [self._q[level]] if level else list(self._q.values())
            return sum(len(q.items) for q in qs)

    def shutdown(self, wait_s: float | None = None) -> None:
        """A3: send pending banners now, wait for a banner a timer thread is still sending (S2, so its
        ``ALERT_FAILED`` is recorded before the store closes), stop the timers, then drop the failure sink.
        The notifier stays usable afterwards."""
        taken: list[tuple[str, list[_Pending]]] = []
        with self._lock:
            for level, q in self._q.items():
                if q.cancel is not None:
                    q.cancel()
                    q.cancel = None
                if q.items:
                    taken.append((level, q.items))
                    if level == "yellow":
                        self._last_yellow = self.clock()
                q.items, q.due = [], None
        for level, items in taken:
            self._send_pending(level, items)
        limit = 2 * self.timeout_s + 1 if wait_s is None else wait_s
        with self._idle:
            if not self._idle.wait_for(lambda: self._inflight == 0, timeout=limit):
                log.error("alert summary still sending at shutdown", extra={"inflight": self._inflight})
        self.sink = None

    # -- internals ---------------------------------------------------------------------------------------
    def _platform_ok(self, capture_id: str | None) -> bool:
        if self.darwin:
            return True
        msg = f"alert channel not implemented on {self.platform} (macOS only): user NOT notified"
        if not self._warned_platform:
            log.warning(msg, extra={"capture_id": capture_id})
            self._warned_platform = True
        else:
            log.debug(msg, extra={"capture_id": capture_id})
        with self._lock:
            self._ok, self._last_failure_at = False, self.wall()
        return False

    def _enqueue_locked(self, level: str, item: _Pending, now: float, due: float) -> bool:
        q = self._q[level]
        if not q.items:
            q.due = due
        q.items.append(item)
        if q.cancel is None:
            q.cancel = self.schedule(max(0.0, q.due - now), lambda: self._on_timer(level))
        return True  # covered by the pending banner (N08)

    def _on_timer(self, level: str = "yellow") -> None:
        try:
            with self._lock:
                q = self._q[level]
                q.cancel = None
                if not q.items:
                    return
                now = self.clock()
                if q.due is not None and now < q.due:  # fired early: wait for the fixed deadline
                    q.cancel = self.schedule(q.due - now, lambda: self._on_timer(level))
                    return
                items, q.items, q.due = q.items, [], None
                if level == "yellow":
                    self._last_yellow = now
                self._inflight += 1
            try:
                self._send_pending(level, items)
            finally:
                with self._idle:
                    self._inflight -= 1
                    self._idle.notify_all()
        except Exception:  # a dead timer must not be silent
            log.exception("alert summary flush crashed")

    def _send_pending(self, level: str, items: list[_Pending]) -> None:
        ids = [it.capture_id for it in items]
        try:
            if len(items) == 1:
                it = items[0]
                msg = capture_message(level, it.title, it.reasons)
            elif level == "red":
                msg = red_summary_message([it.title for it in items])
            else:
                msg = summary_message([it.title for it in items])
            self._deliver(msg, ids, deferred=True)
        except Exception as e:  # never drop the covered captures silently (review N1)
            log.exception("alert summary flush crashed", extra={"capture_ids": ids})
            self._failed(f"{type(e).__name__}: {e}", ids, deferred=True)

    def _attempt(self, argv: list[str]) -> tuple[bool, str]:
        try:
            rc, err = self.runner(argv, self.timeout_s)
        except subprocess.TimeoutExpired:
            return False, f"timed out after {self.timeout_s:g} s"
        except Exception as e:  # FileNotFoundError, PermissionError, any OSError, a broken runner
            return False, f"{type(e).__name__}: {e}"
        err = err or ""
        if rc != 0:
            return False, f"exit {rc}: {err.strip()[-300:]}"
        if any(s in err.lower() for s in _SUPPRESSED):
            return False, f"suppressed by macOS: {err.strip()[-300:]}"
        return True, ""

    def _deliver(self, msg: Message, capture_ids: list[str], *, deferred: bool) -> bool:
        ok, detail = self._attempt(msg.osascript_argv())
        via = "osascript"
        if not ok:
            tn = self.which("terminal-notifier")
            if tn:
                ok2, detail2 = self._attempt(msg.terminal_notifier_argv(tn))
                log.warning(
                    "osascript failed, tried terminal-notifier",
                    extra={"detail": detail, "fallback_ok": ok2, "fallback_detail": detail2},
                )
                if ok2:
                    ok, via = True, "terminal-notifier"
                else:
                    detail = f"{detail}; terminal-notifier: {detail2}"
        if ok:
            with self._lock:
                self._ok = True
                self.sent += 1
            log.info(
                "notification sent", extra={"via": via, "capture_ids": capture_ids, "n": len(capture_ids)}
            )
            return True
        self._failed(detail, capture_ids, deferred)
        return False

    def _failed(self, detail: str, capture_ids: list[str], deferred: bool) -> None:
        with self._lock:
            now = self.clock()
            self._ok, self._last_failure_at = False, self.wall()
            loud = self._last_error_log is None or now - self._last_error_log >= self.window_s
            quiet = self._quiet_failures
            if loud:
                self._last_error_log, self._quiet_failures = now, 0
            else:
                self._quiet_failures += 1
        extra = {"detail": detail, "capture_ids": capture_ids, "deferred": deferred, "suppressed_logs": quiet}
        if loud:
            log.error("notification FAILED: user NOT notified", extra=extra)
        else:
            log.debug("notification FAILED: user NOT notified", extra=extra)
        sink = self.sink
        if deferred and sink is not None:
            n = len(capture_ids)
            for cid in capture_ids:
                try:
                    sink("ALERT_FAILED", f"summary of {n} capture(s) not notified: {detail}"[:300], cid)
                except Exception:
                    log.exception("alert failure sink raised", extra={"capture_id": cid})


_N = Notifier()


def notify(*, capture_id: str, level: str, reasons: list[str], title: str) -> bool:
    return _N.notify(capture_id=capture_id, level=level, reasons=reasons, title=title)


def notify_system(code: str, message: str = "") -> bool:
    return _N.notify_system(code, message)


def send_test() -> bool:
    return _N.send_test()


def status() -> dict:
    """``/status.alerts`` (A5): ``ok`` false after a failed notification until one succeeds."""
    return _N.status()


def shutdown() -> None:
    _N.shutdown()


def set_runner(fn: Runner | None) -> None:
    """A1 seam. ``None`` restores the default subprocess runner."""
    _N.runner = fn or _subprocess_runner


def set_failure_sink(fn: FailureSink | None) -> None:
    """Where a failed *summary* records ``ALERT_FAILED`` (one call per covered capture)."""
    _N.sink = fn


def notifier() -> Notifier:
    return _N


def reset(**kwargs) -> Notifier:
    """Replace the module notifier (tests). Cancels the old timer without sending."""
    global _N
    old = _N
    with old._lock:
        for q in old._q.values():
            if q.cancel is not None:
                q.cancel()
            q.items, q.due, q.cancel = [], None, None
    _N = Notifier(**kwargs)
    return _N
