"""Structured logging: JSON lines in ``<log_dir>/service.jsonl`` (10 MB x 5), ``capture_id`` on each line.

Use ``log.info("msg", extra={"capture_id": cid, ...})``. Extra keys are written as JSON fields. WAV bytes and
other payloads are never logged; callers pass ids and sizes only.
"""

from __future__ import annotations

import json
import logging
import logging.handlers
import sys
import time
from pathlib import Path

_STD = set(vars(logging.makeLogRecord({})).keys()) | {"message", "asctime", "taskName"}
ROOT = "crate_capture"


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        out: dict[str, object] = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created))
            + f".{int(record.msecs):03d}Z",
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
            "capture_id": getattr(record, "capture_id", None),
        }
        for k, v in vars(record).items():
            if k not in _STD and k not in out:
                out[k] = v
        if record.exc_info:
            out["exc"] = self.formatException(record.exc_info)
        return json.dumps(out, default=str, ensure_ascii=False)


def setup_logging(log_dir: Path | None, level: int = logging.INFO, stderr: bool = True) -> None:
    """Configure the ``crate_capture`` logger tree. Idempotent: replaces handlers set by an earlier call."""
    root = logging.getLogger(ROOT)
    for h in list(root.handlers):
        if getattr(h, "_crate_capture", False):
            root.removeHandler(h)
            h.close()
    fmt = JsonFormatter()
    handlers: list[logging.Handler] = []
    if log_dir is not None:
        log_dir.mkdir(parents=True, exist_ok=True)
        handlers.append(
            logging.handlers.RotatingFileHandler(
                log_dir / "service.jsonl", maxBytes=10 * 1024 * 1024, backupCount=5, encoding="utf-8"
            )
        )
    if stderr:
        handlers.append(logging.StreamHandler(sys.stderr))
    for h in handlers:
        h.setFormatter(fmt)
        h._crate_capture = True  # type: ignore[attr-defined]
        root.addHandler(h)
    root.setLevel(level)


def get_logger(name: str) -> logging.Logger:
    return logging.getLogger(name if name.startswith(ROOT) else f"{ROOT}.{name}")
