"""Alert channel (R1). F6 ships a stub; F13 replaces this module with macOS notifications.

Contract F13 keeps: ``notify(capture_id=, level=, reasons=, title=) -> bool``. ``True`` means the user was
alerted (or nothing needed alerting: green). ``False`` means the alert did NOT reach the user; the caller then
records ``ALERT_FAILED`` in ``/status.last_errors``. The stub never pretends: it logs a WARNING and returns
``False`` for every yellow or red (test plan R1-5).
"""

from __future__ import annotations

from .logging import get_logger

log = get_logger("alerts")

IMPLEMENTED = False


def notify(*, capture_id: str, level: str, reasons: list[str], title: str) -> bool:
    if level == "green":
        return True
    log.warning(
        "alert channel not implemented (F13): user NOT notified",
        extra={"capture_id": capture_id, "level": level, "reasons": reasons, "title": title},
    )
    return False
