"""Origin allow-list, CSRF, framing, CSP, traversal and Range for /label, /v1/reviews and audio (T40-T50)."""

from __future__ import annotations

import json

import pytest

from .helpers import EXT_ORIGIN, err, post, review, seed

SELF = ["http://127.0.0.1:47823", "http://localhost:47823"]
FOREIGN = [
    "https://evil.example",
    "http://127.0.0.1:9999",
    "http://localhost.evil.com",
    "http://localhost:47823.evil.com",
    "null",
    "file://",
    "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "HTTP://127.0.0.1:47823",
    "http://127.0.0.1:47823/",
]


def page_requests(cid):
    return [
        ("POST", "/v1/reviews"),
        ("GET", "/v1/label/queue"),
        ("GET", f"/v1/captures/{cid}/audio/clip"),
        ("GET", f"/v1/captures/{cid}"),
        ("GET", "/label"),
        ("GET", "/label/label.mjs"),
    ]


def call(client, method, path, cid, **headers):
    if method == "POST":
        return client.post(
            path,
            content=json.dumps(review(cid, "double", "correct")),
            headers={"Content-Type": "application/json", **headers},
        )
    return client.request(method, path, headers=headers)


def n_reviews(app):
    with app.state.ctx.store.read() as conn:
        return conn.execute("SELECT count(*) FROM reviews").fetchone()[0]


@pytest.mark.parametrize("origin", SELF)
def test_t40_page_origin_allowed(client, app, origin):
    cid = seed(app, "octave")
    for method, path in page_requests(cid):
        r = call(client, method, path, cid, Origin=origin, **{"Sec-Fetch-Site": "same-origin"})
        assert r.status_code in (200, 201, 206), (method, path, r.status_code, r.text[:200])


@pytest.mark.parametrize("origin", FOREIGN)
def test_t41_foreign_origin_blocked(client, app, origin):
    cid = seed(app, "octave")
    reqs = page_requests(cid) + [
        ("POST", f"/v1/captures/{cid}/redeliver"),
        ("POST", f"/v1/captures/{cid}/dismiss"),
        ("POST", "/v1/analyze"),
        ("GET", "/v1/captures?needs_review=true"),
        ("GET", "/v1/status"),
    ]
    for method, path in reqs:
        r = call(client, method, path, cid, Origin=origin)
        err(r, 403, "FORBIDDEN_ORIGIN")
    assert n_reviews(app) == 0


@pytest.mark.parametrize("origin", SELF)
def test_t41_self_origin_only_on_page_routes(client, app, origin):
    cid = seed(app, "octave", state="inboxed")
    for method, path in [
        ("POST", f"/v1/captures/{cid}/redeliver"),
        ("POST", f"/v1/captures/{cid}/dismiss"),
        ("GET", "/v1/status"),
        ("GET", "/v1/captures?needs_review=true"),
    ]:
        assert call(client, method, path, cid, Origin=origin).status_code in (403, 404), path
    assert (
        client.get(
            "/v1/events", params={"role": "observer", "instance": "x"}, headers={"Origin": origin}
        ).status_code
        == 403
    )


def test_t41_extension_origin_unchanged(client, app):
    cid = seed(app, "octave")
    assert client.get("/v1/status", headers={"Origin": EXT_ORIGIN}).status_code == 200
    assert call(client, "POST", "/v1/reviews", cid, Origin=EXT_ORIGIN).status_code == 201


@pytest.mark.parametrize("host", ["evil.example", "127.0.0.1:1234", "localhost", "127.0.0.1"])
@pytest.mark.parametrize("path", ["/label", "/label/label.mjs", "/v1/label/queue"])
def test_t42_dns_rebinding(client, host, path):
    err(client.get(path, headers={"Host": host}), 421, "MISDIRECTED")


@pytest.mark.parametrize("site", ["cross-site", "same-site"])
def test_t43_no_cors_cross_site_blocked(client, app, site):
    """A no-cors fetch / <audio src> from another site carries no Origin but has Sec-Fetch-Site."""
    cid = seed(app, "octave")
    for method, path in [
        ("GET", f"/v1/captures/{cid}/audio/clip"),
        ("GET", f"/v1/captures/{cid}/audio/buffer"),
        ("GET", "/v1/label/queue"),
        ("POST", "/v1/reviews"),
    ]:
        err(call(client, method, path, cid, **{"Sec-Fetch-Site": site}), 403, "FORBIDDEN_ORIGIN")
    assert n_reviews(app) == 0


@pytest.mark.parametrize(
    "ctype", ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", ""]
)
def test_t43_simple_request_csrf(client, app, ctype):
    cid = seed(app, "octave")
    body = json.dumps(review(cid, "double", "correct"))
    headers = {"Content-Type": ctype} if ctype else {}
    err(client.post("/v1/reviews", content=body, headers=headers), 415, "UNSUPPORTED_MEDIA_TYPE")
    assert n_reviews(app) == 0


def test_t44_no_cors_headers(client, app):
    cid = seed(app, "octave")
    for r in [
        client.get("/label"),
        client.get("/v1/label/queue"),
        client.get(f"/v1/captures/{cid}/audio/clip"),
        post(client, review(cid, "double", "correct")),
        client.options(
            "/v1/reviews", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"}
        ),
    ]:
        assert not [h for h in r.headers if h.lower().startswith("access-control-")]


@pytest.mark.parametrize("path", ["/label", "/label/label.mjs", "/label/core.mjs", "/label/label.css"])
def test_t45_t46_security_headers(client, path):
    r = client.get(path)
    assert r.status_code == 200
    csp = r.headers["content-security-policy"]
    assert "frame-ancestors 'none'" in csp and "default-src 'self'" in csp and "script-src 'self'" in csp
    assert "unsafe-inline" not in csp and "unsafe-eval" not in csp
    assert r.headers["x-frame-options"] == "DENY"
    assert r.headers["x-content-type-options"] == "nosniff"


def test_t46_page_loads_nothing_external(client):
    html = client.get("/label").text
    for name in ("label.mjs", "core.mjs", "label.css"):
        html += client.get(f"/label/{name}").text
    assert "http://" not in html.replace("http://127.0.0.1:47823", "") and "https://" not in html
    assert "<script>" not in html  # no inline script (CSP script-src 'self')
    assert "innerHTML" not in html and "outerHTML" not in html and "insertAdjacentHTML" not in html
    assert "eval(" not in html


def test_static_types(client):
    assert client.get("/label").headers["content-type"].startswith("text/html")
    assert client.get("/label/label.mjs").headers["content-type"].startswith("text/javascript")
    assert client.get("/label/label.css").headers["content-type"].startswith("text/css")


@pytest.mark.parametrize(
    "path",
    [
        "/label/..%2f..%2fapp.py",
        "/label/%2e%2e/__init__.py",
        "/label/__init__.py",
        "/label/label.html%00.mjs",
        "/label/" + "a" * 5000,
    ],
)
def test_t48_static_traversal(client, path):
    assert client.get(path).status_code == 404


@pytest.mark.parametrize(
    "path",
    [
        "/v1/captures/..%2f..%2fetc/audio/clip",
        "/v1/captures/%00/audio/clip",
        "/v1/captures/" + "a" * 3000 + "/audio/clip",
        "/v1/captures/0193f2a4-6b1c-7d3e-9f00-4a5b6c7d8e9f/audio/clip",
    ],
)
def test_t48_audio_ids(client, path):
    assert client.get(path).status_code == 404


def test_t48_audio_kind(client, app):
    cid = seed(app, "octave")
    assert client.get(f"/v1/captures/{cid}/audio/meta").status_code == 404
    assert client.get(f"/v1/captures/{cid}/audio/clip").status_code == 200


def test_t49_range(client, app):
    cid = seed(app, "octave")
    full = client.get(f"/v1/captures/{cid}/audio/clip")
    size = len(full.content)
    r = client.get(f"/v1/captures/{cid}/audio/clip", headers={"Range": "bytes=0-99"})
    assert r.status_code == 206 and len(r.content) == 100
    assert r.headers["content-range"] == f"bytes 0-99/{size}"
    assert r.content == full.content[:100]
    bad = client.get(f"/v1/captures/{cid}/audio/clip", headers={"Range": f"bytes={size + 10}-"})
    assert bad.status_code in (200, 416)
    rev = client.get(f"/v1/captures/{cid}/audio/clip", headers={"Range": "bytes=50-10"})
    assert rev.status_code in (200, 400, 416)


@pytest.mark.parametrize(
    "junk", ["'", "<script>alert(1)</script>", "x" * 60, "0193f2a4-6b1c-7d3e-9f00-4a5b6c7d8e9f"]
)
def test_t50_query_junk(client, junk):
    page = client.get("/label", params={"capture_id": junk})
    assert page.status_code == 200 and junk not in page.text
    q = client.get("/v1/label/queue", params={"capture_id": junk})
    assert q.status_code == 200
    assert q.json()["focus"] == {"error": "NOT_FOUND"}
    assert junk not in q.text


def test_t50_overlong_and_bad_cursor(client):
    assert client.get("/v1/label/queue", params={"capture_id": "x" * 100}).status_code == 400
    err(client.get("/v1/label/queue", params={"cursor": "!!!"}), 400, "BAD_REQUEST")
    err(client.get("/v1/label/queue", params={"cursor": "WzEsMl0"}), 400, "BAD_REQUEST")
    err(client.get("/v1/label/queue", params={"limit": 0}), 400, "BAD_REQUEST")


def test_merged_guard_is_pure_asgi_and_runs_every_probe(client, app):
    """Assurance (F6b merge): web.guard runs inside F6b's pure-ASGI _Guard, so disconnect detection and the
    Origin / Sec-Fetch-Site / JSON-only / Host rules hold together on the full app."""
    from starlette.middleware.base import BaseHTTPMiddleware

    from crate_capture.app import _Guard

    classes = [m.cls for m in app.user_middleware]
    assert _Guard in classes and not any(issubclass(c, BaseHTTPMiddleware) for c in classes)
    cid = seed(app, "octave")
    body = json.dumps(review(cid, "double", "correct"))
    js = {"Content-Type": "application/json"}
    err(
        client.post("/v1/reviews", content=body, headers={**js, "Origin": "https://evil.example"}),
        403,
        "FORBIDDEN_ORIGIN",
    )
    err(client.post("/v1/reviews", content=body, headers={**js, "Origin": "null"}), 403, "FORBIDDEN_ORIGIN")
    err(client.get("/v1/events", headers={"Origin": "http://127.0.0.1:47823"}), 403, "FORBIDDEN_ORIGIN")
    err(client.get("/v1/events", headers={"Sec-Fetch-Site": "cross-site"}), 403, "FORBIDDEN_ORIGIN")
    err(
        client.post("/v1/reviews", content=body, headers={"Content-Type": "text/plain"}),
        415,
        "UNSUPPORTED_MEDIA_TYPE",
    )
    err(client.post("/v1/reviews", content=body, headers={**js, "Host": "evil.example"}), 421, "MISDIRECTED")
    assert n_reviews(app) == 0
    assert client.post("/v1/reviews", content=body, headers={**js, "Origin": SELF[0]}).status_code == 201
