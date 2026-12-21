"""/health, /ready, /status (B1, A10, N01-N08), Host/Origin guards (O01-O08), error shapes (A05, L01)."""

from __future__ import annotations

import json

import pytest

from crate_capture import contracts, library

from .helpers import EXT_ORIGIN, Device, IdlePipeline, make_client, post_ok, wait_state


def _set_level(client, cid, level):
    """Simulate an F12 result level on a stored capture (the stub only makes reds)."""
    ctx = client.app.state.ctx
    with ctx.store.tx() as conn:
        res = json.loads(conn.execute("SELECT result FROM captures WHERE capture_id=?", (cid,)).fetchone()[0])
        res["level"] = level
        for d in ("bpm", "key", "downbeat", "system"):
            res[d] = {"level": level, "reasons": [] if level == "green" else ["X_" + d.upper()]}
        conn.execute(
            "UPDATE captures SET result=?, level=?, needs_review=? WHERE capture_id=?",
            (json.dumps(res), level, int(level != "green"), cid),
        )


def test_a04_a10_health(client):
    body = client.get("/v1/health").json()
    assert body["ok"] is True and body["calibrating"] is True and body["pipeline"] == "stub"
    assert body["version"] and body["library_dir"].endswith("Music/crate-capture/library")
    from pathlib import Path

    root = Path(body["library_root"])
    assert root.is_absolute() and root == Path(body["library_dir"]).resolve() and root.is_dir()


def test_n08_ready_ok_and_each_check_failing(client, home, monkeypatch):
    r = client.get("/v1/ready")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True and body["pipeline"] == "stub"
    assert set(body["checks"]) == {"db", "library", "disk", "models", "worker", "queue"}
    assert "stub" in body["checks"]["models"]["detail"]

    ctx = client.app.state.ctx
    monkeypatch.setattr(library, "_free_bytes", lambda p: 0)
    object.__setattr__(ctx.cfg, "disk_min_bytes", 1)
    r = client.get("/v1/ready")
    assert (
        r.status_code == 503
        and r.json()["error"]["code"] == "NOT_READY"
        and "disk" in r.json()["error"]["message"]
    )
    contracts.validate("error", r.json())
    monkeypatch.undo()
    object.__setattr__(ctx.cfg, "disk_min_bytes", 0)

    ctx.pipeline.stop()
    r = client.get("/v1/ready")
    assert r.status_code == 503 and "worker" in r.json()["error"]["message"]


def test_n08_ready_library_and_db(home):
    with make_client(home, pipeline=IdlePipeline()) as c:
        ctx = c.app.state.ctx
        ctx.library.tmp_dir.chmod(0o500)
        try:
            r = c.get("/v1/ready")
            assert r.status_code == 503 and "library" in r.json()["error"]["message"]
        finally:
            ctx.library.tmp_dir.chmod(0o700)
        ctx.store.path.unlink()
        r = c.get("/v1/ready")
        assert r.status_code == 503 and "db" in r.json()["error"]["message"]


def test_n01_n02_n04_n05_status_counts_and_needs_review(client):
    st = client.get("/v1/status").json()
    contracts.validate("status", st)
    assert st["needs_review"] == {"red": 0, "yellow": 0} and st["inserter"] is None
    assert "STUB_PIPELINE" in st["warnings"]

    ids = [post_ok(client, seed=i)[0] for i in range(9)]
    for cid in ids:
        wait_state(client, cid, "delivering")
    for cid in ids[3:5]:
        _set_level(client, cid, "yellow")
    for cid in ids[5:]:
        _set_level(client, cid, "green")
    st = client.get("/v1/status").json()
    contracts.validate("status", st)
    assert st["needs_review"] == {"red": 3, "yellow": 2}
    assert st["counts"] == {"delivering": 9}
    assert st["unacked_events"] == 9
    assert st["oldest_non_final_age_s"] is not None
    # N04: red counted whatever the state
    d = Device(client)
    evs = {e["capture_id"]: e["seq"] for e in d.poll()["events"]}
    d.ack(evs[ids[0]], "inboxed")
    d.ack(evs[ids[1]], "failed")
    st = client.get("/v1/status").json()
    assert st["needs_review"]["red"] == 3
    assert st["counts"] == {"delivering": 7, "inboxed": 1, "insert_failed": 1}
    assert st["inserter"]["instance"] == d.instance
    # N03: a review clears it
    ctx = client.app.state.ctx
    with ctx.store.tx() as conn:
        conn.execute("UPDATE captures SET needs_review=0 WHERE capture_id=?", (ids[2],))
    assert client.get("/v1/status").json()["needs_review"]["red"] == 2


def test_n05_received_not_counted(home):
    with make_client(home, pipeline=IdlePipeline()) as c:
        post_ok(c)
        st = c.get("/v1/status").json()
        contracts.validate("status", st)
        assert st["needs_review"] == {"red": 0, "yellow": 0}
        assert st["counts"] == {"received": 1} and st["oldest_non_final_age_s"] >= 0


def test_n06_n07_last_errors_and_audit(client):
    cid, _, _ = post_ok(client)
    wait_state(client, cid, "delivering")
    st = client.get("/v1/status").json()
    # R1-5: the stub alert does not pretend; every red records ALERT_FAILED
    assert [e["code"] for e in st["last_errors"]] == ["ALERT_FAILED"]
    assert st["last_errors"][0]["count"] == 1
    assert st["last_errors"][0]["capture_id"] == cid
    ctx = client.app.state.ctx
    with ctx.store.tx() as conn:
        for i, verdict in enumerate(["correct", "double", "correct"]):
            body = {
                "review_id": f"r{i}",
                "capture_id": cid,
                "source": "audit",
                "bpm_verdict": verdict,
                "key_verdict": "correct",
                "_shown": {"level": "green"},  # F17 stores what the user judged
            }
            conn.execute(
                "INSERT INTO reviews VALUES (?, ?, NULL, 'audit', ?, 0)", (f"r{i}", cid, json.dumps(body))
            )
    for i in range(15):
        ctx.record_error("X_TEST", f"e{i}")
    st = client.get("/v1/status").json()
    contracts.validate("status", st)
    assert st["audit"] == {"n": 1, "wrong_green": 1}  # F17: counted per capture, not per review row
    assert len(st["last_errors"]) == 10 and st["last_errors"][0]["message"] == "e14"
    assert st["sync_backlog"] == 0


# --- guards ----------------------------------------------------------------------------------------------

ROUTES = [
    ("get", "/v1/status"),
    ("get", "/v1/health"),
    ("post", "/v1/captures"),
    ("get", "/v1/events?role=inserter&instance=00000000-0000-4000-8000-000000000000&timeout=0"),
    ("post", "/v1/events/1/ack"),
    ("post", "/v1/reviews"),
]


def test_o01_o02_allowed(client):
    assert client.get("/v1/status").status_code == 200
    assert client.get("/v1/status", headers={"Origin": EXT_ORIGIN}).status_code == 200


@pytest.mark.parametrize(
    "origin",
    [
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "https://samplette.io",
        "http://localhost:3000",
        "null",
        "",
        EXT_ORIGIN + "/",
        EXT_ORIGIN.upper(),
        EXT_ORIGIN + "xyz",
        "http://127.0.0.1:47823",
    ],
)
@pytest.mark.parametrize("method,path", ROUTES)
def test_o03_o04_o08_bad_origin_403_everywhere(client, origin, method, path):
    r = getattr(client, method)(path, headers={"Origin": origin})
    if origin == "http://127.0.0.1:47823" and path == "/v1/reviews":
        # F17 origin allow-list: the /label page's own origin may post reviews (and nothing else here)
        assert r.status_code != 403
        assert "access-control-allow-origin" not in r.headers
        return
    assert r.status_code == 403
    assert r.json()["error"]["code"] == "FORBIDDEN_ORIGIN"
    assert "access-control-allow-origin" not in r.headers


def test_o05_preflight(client):
    r = client.options(
        "/v1/captures", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"}
    )
    assert r.status_code == 403
    r = client.options(
        "/v1/captures", headers={"Origin": EXT_ORIGIN, "Access-Control-Request-Method": "POST"}
    )
    assert r.status_code == 405  # no CORS needed: the extension has host_permissions (S3)


@pytest.mark.parametrize(
    "host", ["evil.example", "127.0.0.1", "127.0.0.1:1", "localhost", "0.0.0.0:47823", ""]
)
def test_o06_host_header_421(client, host):
    r = client.get("/v1/status", headers={"Host": host})
    assert r.status_code == 421
    contracts.validate("error", r.json())


def test_o06_localhost_accepted(client):
    assert client.get("/v1/status", headers={"Host": "localhost:47823"}).status_code == 200


def test_o07_extension_id_matches_manifest():
    from pathlib import Path

    from crate_capture.config import EXTENSION_ID

    root = Path(__file__).resolve().parents[4]
    docs = (root / ".team/design/implementation.md").read_text()
    assert EXTENSION_ID in docs
    wxt = root / "extension/wxt.config.ts"
    if wxt.exists():  # F3 merged
        assert "key" in wxt.read_text()


# --- error shapes ----------------------------------------------------------------------------------------


def test_a05_framework_errors_are_error_v1(client):
    for r in (
        client.get("/v1/nope"),
        client.delete("/v1/status"),
        client.get("/v1/events"),
        client.get("/v1/captures", params={"limit": "x"}),
    ):
        assert r.status_code in (400, 404, 405)
        contracts.validate("error", r.json())


def test_l01_unhandled_exception_is_500_error_v1_and_recorded(client, monkeypatch):
    import crate_capture.api.health as h

    monkeypatch.setattr(h, "ready_checks", lambda ctx: 1 / 0)
    r = client.get("/v1/ready")
    assert r.status_code == 500
    contracts.validate("error", r.json())
    assert r.json()["error"] == {"code": "INTERNAL", "message": "internal error (logged)", "retryable": True}
    assert client.get("/v1/status").json()["last_errors"][0]["code"] == "INTERNAL"
