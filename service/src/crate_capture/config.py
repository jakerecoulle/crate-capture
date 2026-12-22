"""Service configuration (spec §2 runtime paths, §3.3 stale/lease constants).

Sources, in order: built-in defaults, then ``<state>/config.toml`` (optional), then a few env vars
(``CRATE_CAPTURE_HOME``, ``CRATE_CAPTURE_LIBRARY``, ``CRATE_CAPTURE_LOG_DIR``, ``CRATE_CAPTURE_PORT``).
An unreadable or invalid config file is a :class:`ConfigError`: the service never starts on defaults
that silently point at another library.
"""

from __future__ import annotations

import os
import signal
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, fields, replace
from pathlib import Path

EXTENSION_ID = "kgbhjcpfldnmldjocipmbjbfhdpebhef"
"""Pinned by the manifest key in ``extension/wxt.config.ts`` (spec §2)."""

HOST = "127.0.0.1"
DEFAULT_PORT = 47823


class ConfigError(ValueError):
    """The configuration cannot be used; the message says why."""


@dataclass(frozen=True)
class Config:
    state_dir: Path
    library_dir: Path
    log_dir: Path
    port: int = DEFAULT_PORT
    stale_after_s: float = 7200.0
    offline_window_s: float = 60.0
    lease_timeout_s: float = 30.0
    """Lease TTL (F6b): a holder that has not renewed (poll, ack) for this long loses the lease. Covers the
    device's op list (15 s) + ack (10 s) gap with margin; an in-flight insert is protected separately."""
    inflight_timeout_s: float = 60.0
    """F6b review B1: an insert delivered to an instance stays bound to it (never delivered to another one)
    until acked or this long after delivery, whatever the lease does. Then it goes out flagged redelivery."""
    lease_renew_s: float = 5.0
    """F6b: a parked long-poll re-touches the lease this often, so the TTL is independent of the poll
    timeout. ``load_config`` keeps ``2 * lease_renew_s <= lease_timeout_s``."""
    poll_default_timeout_s: float = 25.0
    poll_max_timeout_s: float = 30.0
    poll_batch: int = 20
    max_audio_bytes: int = 256 * 1024 * 1024
    max_meta_bytes: int = 1024 * 1024
    max_readback_bytes: int = 64 * 1024
    disk_min_bytes: int = 2_000_000_000
    events_retention_days: float = 30.0
    stuck_after_s: float = 60.0
    """/ready: queue degraded when a capture waited this long and the pipeline made no progress as long."""
    tmp_sweep_min_age_s: float = 0.0
    """Tmp files younger than this survive the startup sweep (0 = sweep all; one service per state dir)."""
    extension_id: str = EXTENSION_ID
    sync_dir: Path | None = None
    sync_retry_s: float = 300.0
    features_key: bool = False
    """``[features] key`` in config.toml (M1 MVP pivot, 2026-12-22): key is out of the MVP. Off: key is not in
    the clip level, the name or the device UI. The key code paths stay and turn back on with ``key = true``."""

    @property
    def host(self) -> str:
        return HOST

    @property
    def db_path(self) -> Path:
        return self.state_dir / "state.sqlite"

    @property
    def allowed_origins(self) -> frozenset[str]:
        return frozenset({f"chrome-extension://{self.extension_id}"})

    @property
    def allowed_hosts(self) -> frozenset[str]:
        return frozenset({f"127.0.0.1:{self.port}", f"localhost:{self.port}"})


_TUNABLE = {
    f.name
    for f in fields(Config)
    if f.name not in ("state_dir", "library_dir", "log_dir", "sync_dir", "extension_id", "features_key")
}


def _home(env: Mapping[str, str]) -> Path:
    return Path(env.get("HOME") or Path.home())


def icloud_root(env: Mapping[str, str] = os.environ) -> Path:
    return _home(env) / "Library" / "Mobile Documents"


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def check_library_path(library: Path, env: Mapping[str, str] = os.environ) -> None:
    """Charter: the service never writes inside iCloud (``~/Music/library``)."""
    if _is_within(library, icloud_root(env)):
        raise ConfigError(f"library_dir {library} is inside iCloud (~/Music/library); refusing")


def _path(value: object, key: str, home: Path) -> Path:
    if not isinstance(value, str) or not value:
        raise ConfigError(f"config.toml: {key} must be a non-empty string")
    p = home / value[2:] if value.startswith("~/") else Path(value)
    if not p.is_absolute():
        raise ConfigError(f"config.toml: {key} must be an absolute path, got {value!r}")
    return p


FEATURES = {"key": "features_key"}


def _features(value: object, path: Path) -> dict[str, bool]:
    """``[features]``: on/off switches (booleans only)."""
    if not isinstance(value, dict):
        raise ConfigError(f"{path}: [features] must be a table")
    out: dict[str, bool] = {}
    for k, v in value.items():
        if k not in FEATURES:
            raise ConfigError(f"{path}: unknown feature {k!r}")
        if not isinstance(v, bool):
            raise ConfigError(f"{path}: features.{k} must be true or false")
        out[FEATURES[k]] = v
    return out


def load_config(env: Mapping[str, str] = os.environ) -> Config:
    home = _home(env)
    state = (
        Path(env["CRATE_CAPTURE_HOME"])
        if env.get("CRATE_CAPTURE_HOME")
        else (home / "Library" / "Application Support" / "crate-capture")
    )
    cfg = Config(
        state_dir=state,
        library_dir=home / "Music" / "crate-capture" / "library",
        log_dir=home / "Library" / "Logs" / "crate-capture",
    )
    path = state / "config.toml"
    if path.exists():
        try:
            data = tomllib.loads(path.read_text())
        except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as e:
            raise ConfigError(f"{path}: cannot read config: {e}") from e
        changes: dict[str, object] = {}
        for key, value in data.items():
            if key in ("library_dir", "log_dir", "sync_dir"):
                changes[key] = _path(value, key, home)
            elif key == "features":
                changes.update(_features(value, path))
            elif key in _TUNABLE:
                default = getattr(cfg, key)
                if isinstance(value, bool) or not isinstance(value, int | float):
                    raise ConfigError(f"{path}: {key} must be a number")
                if isinstance(default, int) and not isinstance(value, int):
                    raise ConfigError(f"{path}: {key} must be an integer")
                if value < 0:
                    raise ConfigError(f"{path}: {key} must be >= 0")
                changes[key] = type(default)(value)
            else:
                raise ConfigError(f"{path}: unknown key {key!r}")
        cfg = replace(cfg, **changes)  # type: ignore[arg-type]
    if env.get("CRATE_CAPTURE_LIBRARY"):
        cfg = replace(cfg, library_dir=Path(env["CRATE_CAPTURE_LIBRARY"]))
    if env.get("CRATE_CAPTURE_LOG_DIR"):
        cfg = replace(cfg, log_dir=Path(env["CRATE_CAPTURE_LOG_DIR"]))
    if env.get("CRATE_CAPTURE_PORT"):
        try:
            cfg = replace(cfg, port=int(env["CRATE_CAPTURE_PORT"]))
        except ValueError as e:
            raise ConfigError(f"CRATE_CAPTURE_PORT must be an integer: {e}") from e
    if not (0 < cfg.lease_renew_s and 2 * cfg.lease_renew_s <= cfg.lease_timeout_s):
        raise ConfigError(
            f"lease_renew_s ({cfg.lease_renew_s}) must be > 0 and at most half of lease_timeout_s"
            f" ({cfg.lease_timeout_s})"
        )
    if cfg.inflight_timeout_s < cfg.lease_timeout_s:
        raise ConfigError("inflight_timeout_s must be >= lease_timeout_s")
    if not 0 <= cfg.port < 65536:
        raise ConfigError(f"port {cfg.port} out of range")
    check_library_path(cfg.library_dir, env)
    return cfg


def fault(point: str) -> None:
    """Chaos hook for integration tests and the bench: ``CRATE_FAULT=<point>`` kills this process with
    SIGKILL at that point. A no-op unless the variable names this exact point."""
    if os.environ.get("CRATE_FAULT") == point:
        os.kill(os.getpid(), signal.SIGKILL)
