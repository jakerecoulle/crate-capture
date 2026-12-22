"""The ``/label`` page's static files and the request guard for browser callers (F17 origin allow-list).

Threat: any web page open on the Mac can send requests to ``127.0.0.1``. Browsers add ``Origin`` to every
cross-origin POST (and to CORS GETs), and ``Sec-Fetch-Site`` to every request. The rules:

- ``Origin`` present: the extension's origin is allowed everywhere; the service's own origins
  (``http://127.0.0.1:<port>``, ``http://localhost:<port>``) only on the label page's routes. Anything else,
  including ``null`` (sandboxed frames, ``file://``) and other ports, is 403 ``FORBIDDEN_ORIGIN``.
- ``Sec-Fetch-Site: cross-site|same-site`` on the event log, reviews, the label queue and audio is 403: a
  no-cors ``<audio src>`` or ``fetch(..., {mode: "no-cors"})`` from another site carries no ``Origin``.
- No CORS headers are ever sent; ``POST /v1/reviews`` takes ``application/json`` only (415), so a no-preflight
  form or ``text/plain`` POST cannot write a label.
- The Host check (421, F6 A9) runs before this in ``app.py`` and stops DNS rebinding.
"""

from __future__ import annotations

import re
from importlib import resources

from ..config import Config

_AUDIO = re.compile(r"^/v1/captures/[^/]+/audio/[^/]+$")
_CAPTURE = re.compile(r"^/v1/captures/[^/]+$")
_NO_CROSS_SITE = ("/v1/events", "/v1/reviews", "/v1/label/")

STATIC = {
    "label.mjs": "text/javascript; charset=utf-8",
    "core.mjs": "text/javascript; charset=utf-8",
    "label.css": "text/css; charset=utf-8",
}
"""Files served under ``/label/<name>``: a fixed table, never a path taken from the URL (T48)."""

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self' blob:; "
    "connect-src 'self'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; "
    "frame-ancestors 'none'"
)
SECURITY_HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}


def self_origins(cfg: Config) -> frozenset[str]:
    return frozenset({f"http://127.0.0.1:{cfg.port}", f"http://localhost:{cfg.port}"})


def is_page_route(method: str, path: str) -> bool:
    """Routes the label page itself calls (its own origin is allowed only here)."""
    if path == "/label" or path.startswith("/label/"):
        return method in ("GET", "HEAD")
    if path == "/v1/reviews":
        return method == "POST"
    if path.startswith("/v1/label/"):
        return method in ("GET", "HEAD")
    if _AUDIO.match(path) or _CAPTURE.match(path):
        return method in ("GET", "HEAD")
    return False


def guard(cfg: Config, method: str, path: str, headers) -> str | None:  # noqa: ANN001
    """``None`` when allowed, else the reason for a 403 ``FORBIDDEN_ORIGIN``."""
    if headers.get("sec-fetch-site") in ("cross-site", "same-site") and (
        path.startswith(_NO_CROSS_SITE) or _AUDIO.match(path)
    ):
        return f"cross-site request to {path.split('?')[0][:40]}"
    origin = headers.get("origin")
    if origin is None or origin in cfg.allowed_origins:
        return None
    if origin in self_origins(cfg) and is_page_route(method, path):
        return None
    return f"Origin {origin[:80]!r} not allowed"


def read_static(name: str) -> bytes:
    return resources.files(__package__).joinpath(name).read_bytes()
